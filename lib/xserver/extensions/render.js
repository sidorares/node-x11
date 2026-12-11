'use strict';

// RENDER extension for the pure-JS X server.
//
// The wire decoder mirrors this repo's client encoder (lib/ext/render.js).
// Two deviations from stock renderproto follow from that:
//  - AddGlyphs images arrive with rows already padded to a 4-byte stride and
//    offX/offY already divided down to whole pixels by the client.
//  - AddTraps carries SPANFIX trapezoids (top l/r/y, bottom l/r/y), the same
//    layout Xorg uses for AddTraps.
//
// Trapezoids, Triangles, TriStrip, TriFan and AddTraps rasterize as pixman
// does (lib/render-raster.js), byte for byte: a client can draw the same mask
// here as on Xvfb or Xorg.
//
// Pixel model: pictures composite in premultiplied ARGB over the server's
// Uint32 rasters. How the 32-bit cell maps to channels depends on the
// picture format depth:
//  - 32 (rgba32): full 0xAARRGGBB, premultiplied.
//  - 24 (rgb24):  0x00RRGGBB; alpha reads as 255, writes drop alpha and keep
//    the top byte 0 - the core server (compose(), GetImage, PutImage) only
//    understands the low 24 bits, so we must not invent data up there.
//  -  8 (a8):     alpha in the low byte, color reads as premultiplied black.
//  -  1 (mono1):  alpha in bit 0.

const { XError, codes } = require('../errors');
const renderRaster = require('../../render-raster');
const { isBlendOp, blendPixel } = require('./render-blend');

// RENDER errors, as offsets from the extension's firstError
const ERR_PICTFORMAT = 0;
const ERR_PICTURE = 1;
const ERR_PICTOP = 2;
const ERR_GLYPHSET = 3;
const ERR_GLYPH = 4;

const FIXED = 65536; // 16.16 fixed point
const pad4 = n => (n + 3) & ~3;

// picture format ids: arbitrary XIDs outside any client's resource range.
// The descriptors are exactly what the client's require('render') handshake
// looks for to derive Render.rgba32 / rgb24 / a8 / mono1.
const FORMAT_LIST = [
    { id: 0x101, depth: 32, r: [16, 255], g: [8, 255], b: [0, 255], a: [24, 255] }, // rgba32
    { id: 0x102, depth: 24, r: [16, 255], g: [8, 255], b: [0, 255], a: [0, 0] },    // rgb24
    { id: 0x103, depth: 8, r: [0, 0], g: [0, 0], b: [0, 0], a: [0, 255] },          // a8
    { id: 0x104, depth: 1, r: [0, 0], g: [0, 0], b: [0, 0], a: [0, 1] }             // mono1
];
const RGB24_ID = 0x102;
const formats = new Map();
for (const f of FORMAT_LIST)
    formats.set(f.id, f);

// per-server firstError (error codes are allocated at registration time)
const firstErrors = new WeakMap();
const renderError = (server, offset, badValue) =>
    new XError(firstErrors.get(server) + offset, badValue);

// wire COLOR (4 x CARD16 in r/g/b/a order, premultiplied) -> [a, r, g, b]
// floats 0..255. 65535 / 255 === 257 exactly.
function readColor(body, off) {
    return [
        body.readUInt16LE(off + 6) / 257,
        body.readUInt16LE(off) / 257,
        body.readUInt16LE(off + 2) / 257,
        body.readUInt16LE(off + 4) / 257
    ];
}

// ---------------------------------------------------------------------
// raster channel access (see the pixel-model note above)

function readPx(raster, depth, x, y, out) {
    const p = raster.data[y * raster.width + x];
    switch (depth) {
        case 32:
            out[0] = (p >>> 24) & 0xff;
            out[1] = (p >>> 16) & 0xff;
            out[2] = (p >>> 8) & 0xff;
            out[3] = p & 0xff;
            return out;
        case 24:
            out[0] = 255;
            out[1] = (p >>> 16) & 0xff;
            out[2] = (p >>> 8) & 0xff;
            out[3] = p & 0xff;
            return out;
        case 8:
            out[0] = p & 0xff;
            out[1] = 0;
            out[2] = 0;
            out[3] = 0;
            return out;
        default: // 1
            out[0] = (p & 1) * 255;
            out[1] = 0;
            out[2] = 0;
            out[3] = 0;
            return out;
    }
}

const clamp255 = v => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

function writePx(raster, depth, x, y, a, r, g, b) {
    const i = y * raster.width + x;
    switch (depth) {
        case 32:
            raster.data[i] =
                ((clamp255(a) << 24) | (clamp255(r) << 16) | (clamp255(g) << 8) | clamp255(b)) >>> 0;
            return;
        case 24:
            raster.data[i] = ((clamp255(r) << 16) | (clamp255(g) << 8) | clamp255(b)) >>> 0;
            return;
        case 8:
            raster.data[i] = clamp255(a);
            return;
        default: // 1
            raster.data[i] = a >= 128 ? 1 : 0;
    }
}

// ---------------------------------------------------------------------
// Porter-Duff (premultiplied). Fills out[0]=Fa, out[1]=Fb for the src/dst
// contribution; result channel = src*Fa + dst*Fb, alphas included. Returns
// false for an operator this server does not implement, so the caller can
// raise BadPictOp.
//
// The out-parameter is not style: this runs once per composited pixel, and
// returning a fresh [Fa, Fb] made the garbage collector a measurable share
// of a window repaint.

function blendFactors(op, as, ad, out) {
    switch (op) {
        case 0: out[0] = 0; out[1] = 0; return true;                 // Clear
        case 1: out[0] = 1; out[1] = 0; return true;                 // Src
        case 2: out[0] = 0; out[1] = 1; return true;                 // Dst
        case 3: out[0] = 1; out[1] = 1 - as; return true;            // Over
        case 4: out[0] = 1 - ad; out[1] = 1; return true;            // OverReverse
        case 5: out[0] = ad; out[1] = 0; return true;                // In
        case 6: out[0] = 0; out[1] = as; return true;                // InReverse
        case 7: out[0] = 1 - ad; out[1] = 0; return true;            // Out
        case 8: out[0] = 0; out[1] = 1 - as; return true;            // OutReverse
        case 9: out[0] = ad; out[1] = 1 - as; return true;           // Atop
        case 10: out[0] = 1 - ad; out[1] = as; return true;          // AtopReverse
        case 11: out[0] = 1 - ad; out[1] = 1 - as; return true;      // Xor
        case 12: out[0] = 1; out[1] = 1; return true;                // Add
        case 13:                                                     // Saturate
            out[0] = as > 0 ? Math.min(1, (1 - ad) / as) : 1;
            out[1] = 1;
            return true;
        default: return false;                 // caller raises BadPictOp
    }
}

// Whether this server composites `op`: a Porter-Duff operator blendFactors
// knows, or one of 0.11's blend operators (render-blend.js), which no pair of
// factors describes. The Disjoint and Conjoint operators of 0.2 are neither.
function knownOp(op) {
    return isBlendOp(op) || blendFactors(op, 0, 0, [0, 0]);
}

/**
 * True when this operator's factors do not depend on the destination alpha,
 * in which case a constant-alpha source gives one pair of factors for a
 * whole span. Probed rather than listed, so it cannot drift out of step with
 * blendFactors; `out` is left holding those factors.
 */
function constantFactors(op, as, out) {
    const lo = [0, 0];
    blendFactors(op, as, 0, lo);
    blendFactors(op, as, 1, out);
    return lo[0] === out[0] && lo[1] === out[1];
}

// Fast paths specialise the common spans (constant source, untransformed
// blit, plain fill) and must agree with the general loop pixel for pixel.
// The toggle is a test hook, not protocol API: test/xserver/render-fastpath.js
// renders the same scenes twice and compares the rasters.
let fastPaths = true;

// a8 onto a8 through an operator is a function of the two alphas alone, so
// the blend is worked out once for all 65,536 pairs, per operator, the first
// time that operator is asked for: combining a mask with a clip — ntk does it
// for every clipped glyph run — is a lookup a pixel rather than a blend. The
// entries are the general loop's own arithmetic, so they are its answers.
const a8Tables = new Map();
function a8Table(op) {
    let table = a8Tables.get(op);
    if (table)
        return table;
    table = new Uint8Array(65536);
    const fac = [0, 0];
    for (let sa = 0; sa < 256; sa++) {
        for (let da = 0; da < 256; da++) {
            blendFactors(op, sa / 255, da / 255, fac);
            table[(sa << 8) | da] = clamp255(sa * fac[0] + da * fac[1]);
        }
    }
    a8Tables.set(op, table);
    return table;
}

// ---------------------------------------------------------------------
// Which operators leave the destination alone where the source is
// transparent: pixman's zero_src_has_no_effect. For these a trapezoid
// request's mask need only cover the trapezoids' extents; for the rest
// (Clear, Src, In, InReverse, Out, AtopReverse, and Saturate, which pixman's
// table leaves out) it covers the whole destination, and the operator
// reaches every pixel of it.
//
// pixman's table stops at Saturate, so it composites a blend operator across
// the whole destination too. Each of them leaves the destination as it was
// where the source is transparent (render-blend.js), so the pixels are the
// same either way, and this server takes the extents for them: through the
// general loop, the whole of a window is a lot of pixels to find unchanged.
const ZERO_SRC_HAS_NO_EFFECT = [
    false, false, true, true, true, false, false,
    false, true, true, false, true, true, false
];

// ---------------------------------------------------------------------
// gradient color lookup. Stops are [{offset, color: [a,r,g,b]}], straight,
// sorted by offset; t outside the stop range clamps to the edge stops (pad).

function gradientAt(stops, t) {
    if (stops.length === 0)
        return [0, 0, 0, 0];
    if (!(t > stops[0].offset))
        return stops[0].color;
    const last = stops[stops.length - 1];
    if (!(t < last.offset))
        return last.color;
    for (let i = 1; i < stops.length; i++) {
        if (t <= stops[i].offset) {
            const a = stops[i - 1];
            const b = stops[i];
            const span = b.offset - a.offset;
            const f = span > 0 ? (t - a.offset) / span : 0;
            return [
                a.color[0] + (b.color[0] - a.color[0]) * f,
                a.color[1] + (b.color[1] - a.color[1]) * f,
                a.color[2] + (b.color[2] - a.color[2]) * f,
                a.color[3] + (b.color[3] - a.color[3]) * f
            ];
        }
    }
    return last.color;
}

function getPicture(server, xid) {
    const res = server.resources.get(xid);
    if (!res || res.type !== 'picture')
        throw renderError(server, ERR_PICTURE, xid);
    return res;
}

function getGlyphset(server, xid) {
    const res = server.resources.get(xid);
    if (!res || res.type !== 'glyphset')
        throw renderError(server, ERR_GLYPHSET, xid);
    return res;
}

// pictures with backing storage (as opposed to solid/gradient sources)
function targetRaster(pict) {
    if (!pict.drawable)
        throw new XError(codes.Match, pict.id);
    return pict.drawable.raster; // read per-op: window rasters are replaced on resize
}

function damage(server, pict) {
    if (pict.drawable && pict.drawable.type === 'window')
        server.damageWindow(pict.drawable);
}

// Clip rectangles sorted by x, cached on the picture, so a row's allowed
// spans can be produced by one linear scan. Invalidated whenever the clip is
// replaced (applyPictureValues / setPictureClipRectangles).
function sortedClip(pict) {
    const clip = pict.clip;
    if (!clip)
        return null;
    if (pict._clipSortedFor !== clip) {
        pict._clipSorted = clip.slice().sort((a, b) => a.x - b.x);
        pict._clipSortedFor = clip;
    }
    return pict._clipSorted;
}

/**
 * The x intervals of row `Y` that the clip allows, intersected with
 * [x0, x1) and written into `out` as flat [start, end) pairs.
 *
 * They come out merged and non-overlapping, which is not a detail: a
 * fast path draws each span once, and overlapping clip rectangles would
 * otherwise composite a pixel twice — visibly wrong for every operator
 * that is not idempotent, Over included.
 */
function clipRowSpans(sorted, Y, x0, x1, out) {
    out.length = 0;
    let curA = -1;
    let curB = -1;
    for (let i = 0; i < sorted.length; i++) {
        const r = sorted[i];
        if (Y < r.y || Y >= r.y + r.height)
            continue;
        const a = r.x < x0 ? x0 : r.x;
        const rb = r.x + r.width;
        const b = rb > x1 ? x1 : rb;
        if (a >= b)
            continue;
        if (curA < 0) {
            curA = a;
            curB = b;
        } else if (a <= curB) {
            if (b > curB)
                curB = b;
        } else {
            out.push(curA, curB);
            curA = a;
            curB = b;
        }
    }
    if (curA >= 0)
        out.push(curA, curB);
    return out;
}

// clip set by SetPictureClipRectangles: null (no clip) or rects in drawable
// coordinates. All write loops test destination pixels against it.
function inClip(pict, x, y) {
    const clip = pict.clip;
    if (!clip)
        return true;
    for (let i = 0; i < clip.length; i++) {
        const r = clip[i];
        if (x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height)
            return true;
    }
    return false;
}

// -------------------------------------------------------------------
// sampling: (x, y) are source-space coordinates at pixel centers
// (caller passes srcX + i + 0.5). The picture transform maps them into
// texture space, then the filter fetches texels honoring `repeat`.

function fetchTexel(pict, ix, iy, out) {
    const raster = pict.drawable.raster;
    const W = raster.width;
    const H = raster.height;
    switch (pict.repeat) {
        case 1: // Normal: tile
            ix = ((ix % W) + W) % W;
            iy = ((iy % H) + H) % H;
            break;
        case 2: // Pad: clamp to edge
            ix = ix < 0 ? 0 : ix >= W ? W - 1 : ix;
            iy = iy < 0 ? 0 : iy >= H ? H - 1 : iy;
            break;
        case 3: { // Reflect
            ix = ((ix % (2 * W)) + 2 * W) % (2 * W);
            if (ix >= W)
                ix = 2 * W - 1 - ix;
            iy = ((iy % (2 * H)) + 2 * H) % (2 * H);
            if (iy >= H)
                iy = 2 * H - 1 - iy;
            break;
        }
        default: // None: outside is transparent black
            if (ix < 0 || iy < 0 || ix >= W || iy >= H) {
                out[0] = out[1] = out[2] = out[3] = 0;
                return out;
            }
    }
    return readPx(raster, pict.format.depth, ix, iy, out);
}

function applyTransform(pict, x, y, out2) {
    const m = pict.transform;
    if (!m) {
        out2[0] = x;
        out2[1] = y;
        return out2;
    }
    const w = m[6] * x + m[7] * y + m[8];
    const inv = w !== 0 ? 1 / w : 0;
    out2[0] = (m[0] * x + m[1] * y + m[2]) * inv;
    out2[1] = (m[3] * x + m[4] * y + m[5]) * inv;
    return out2;
}

function gradientParam(pict, x, y) {
    switch (pict.kind) {
        case 'linear': {
            const dx = pict.p2[0] - pict.p1[0];
            const dy = pict.p2[1] - pict.p1[1];
            const lenSq = dx * dx + dy * dy;
            if (lenSq === 0)
                return 0;
            return ((x - pict.p1[0]) * dx + (y - pict.p1[1]) * dy) / lenSq;
        }
        case 'radial': {
            // two-circle gradient (canvas createRadialGradient semantics):
            // largest s with |P - lerp(c1,c2,s)| = lerp(r1,r2,s)
            const cdx = pict.p2[0] - pict.p1[0];
            const cdy = pict.p2[1] - pict.p1[1];
            const dr = pict.r2 - pict.r1;
            const pdx = x - pict.p1[0];
            const pdy = y - pict.p1[1];
            const a = cdx * cdx + cdy * cdy - dr * dr;
            const b = pdx * cdx + pdy * cdy + pict.r1 * dr;
            const c = pdx * pdx + pdy * pdy - pict.r1 * pict.r1;
            if (Math.abs(a) < 1e-9)
                return b !== 0 ? c / (2 * b) : 0;
            const disc = b * b - a * c;
            if (disc < 0)
                return 0;
            // largest root of a*s^2 - 2b*s + c = 0; for a < 0 (always the
            // case for concentric canvas-style gradients, where
            // a = -dr^2) that is the (b - sqrt)/a branch
            const sq = Math.sqrt(disc);
            return a > 0 ? (b + sq) / a : (b - sq) / a;
        }
        default: { // conical; angle is in degrees per renderproto
            const ang = Math.atan2(y - pict.p1[1], x - pict.p1[0]);
            let t = (ang - (pict.angle * Math.PI) / 180) / (2 * Math.PI);
            t -= Math.floor(t);
            return t;
        }
    }
}

// returns sample(x, y, out) -> out = [a, r, g, b] floats 0..255
function makeSampler(pict) {
    if (pict.kind === 'solid') {
        const c = pict.color;
        return (x, y, out) => {
            out[0] = c[0];
            out[1] = c[1];
            out[2] = c[2];
            out[3] = c[3];
            return out;
        };
    }
    if (pict.kind === 'linear' || pict.kind === 'radial' || pict.kind === 'conical') {
        const pos = [0, 0];
        return (x, y, out) => {
            applyTransform(pict, x, y, pos);
            // A gradient's stop colours are straight, not premultiplied, as
            // X.org hands them to pixman, which interpolates them straight and
            // premultiplies what it comes to. Every other colour the server
            // reads arrives premultiplied. Taken as premultiplied, half-alpha
            // red over black drew #ff0000 here and #800000 under Xvfb.
            const c = gradientAt(pict.stops, gradientParam(pict, pos[0], pos[1]));
            const a = c[0] / 255;
            out[0] = c[0];
            out[1] = c[1] * a;
            out[2] = c[2] * a;
            out[3] = c[3] * a;
            return out;
        };
    }

    // drawable-backed picture
    const pos = [0, 0];
    const filter = pict.filter;
    if (filter === 'bilinear') {
        const t00 = [0, 0, 0, 0];
        const t10 = [0, 0, 0, 0];
        const t01 = [0, 0, 0, 0];
        const t11 = [0, 0, 0, 0];
        return (x, y, out) => {
            applyTransform(pict, x, y, pos);
            const u = pos[0] - 0.5;
            const v = pos[1] - 0.5;
            const x0 = Math.floor(u);
            const y0 = Math.floor(v);
            const fx = u - x0;
            const fy = v - y0;
            fetchTexel(pict, x0, y0, t00);
            fetchTexel(pict, x0 + 1, y0, t10);
            fetchTexel(pict, x0, y0 + 1, t01);
            fetchTexel(pict, x0 + 1, y0 + 1, t11);
            for (let c = 0; c < 4; c++) {
                const top = t00[c] + (t10[c] - t00[c]) * fx;
                const bot = t01[c] + (t11[c] - t01[c]) * fx;
                out[c] = top + (bot - top) * fy;
            }
            return out;
        };
    }
    if (filter === 'convolution' && pict.filterParams && pict.filterParams.length > 2) {
        const kw = Math.max(1, Math.round(pict.filterParams[0]));
        const kh = Math.max(1, Math.round(pict.filterParams[1]));
        const kernel = pict.filterParams.slice(2);
        const tex = [0, 0, 0, 0];
        return (x, y, out) => {
            applyTransform(pict, x, y, pos);
            const x0 = Math.floor(pos[0] - kw / 2 + 0.5);
            const y0 = Math.floor(pos[1] - kh / 2 + 0.5);
            out[0] = out[1] = out[2] = out[3] = 0;
            for (let j = 0; j < kh; j++) {
                for (let i = 0; i < kw; i++) {
                    const k = kernel[j * kw + i];
                    if (k === 0)
                        continue;
                    fetchTexel(pict, x0 + i, y0 + j, tex);
                    out[0] += tex[0] * k;
                    out[1] += tex[1] * k;
                    out[2] += tex[2] * k;
                    out[3] += tex[3] * k;
                }
            }
            return out;
        };
    }
    // nearest (also the stand-in for fast/good/best/binomial/gaussian)
    return (x, y, out) => {
        applyTransform(pict, x, y, pos);
        return fetchTexel(pict, Math.floor(pos[0]), Math.floor(pos[1]), out);
    };
}

/**
 * The one colour this picture samples to everywhere, or null if it varies.
 *
 * A solid fill is the obvious case. The other one matters more in practice:
 * toolkits routinely express flat paint as a **1x1 pixmap with repeat**,
 * which samples to the same texel at every coordinate no matter the
 * transform — ntk does exactly this, so without it the constant-source fast
 * paths almost never fire on real drawing.
 *
 * Repeat None is excluded because outside the single texel it is transparent
 * black rather than the texel, and a convolution filter is excluded because
 * it scales the result by the kernel sum.
 */
function constantColorOf(pict) {
    if (pict.kind === 'solid')
        return pict.color;
    if (!pict.drawable || pict.repeat === 0)
        return null;
    if (pict.filter === 'convolution' && pict.filterParams && pict.filterParams.length > 2)
        return null;
    const raster = pict.drawable.raster;
    if (!raster || raster.width !== 1 || raster.height !== 1)
        return null;
    return readPx(raster, pict.format.depth, 0, 0, [0, 0, 0, 0]);
}

// Can compositeSpanFast blit straight out of this picture's raster? Only
// when nothing between the source coordinate and the texel bends it: no
// transform (the callers' half-pixel offsets then floor back to the integer
// source coordinate) and no resampling filter.
function isDirectSource(pict) {
    return !!pict && !pict.transform && !!pict.drawable &&
        pict.filter !== 'bilinear' &&
        !(pict.filter === 'convolution' && pict.filterParams && pict.filterParams.length > 2);
}

// -------------------------------------------------------------------
// the core composite loop, shared by Composite / the coverage requests /
// glyphs. `coverage(i, j)` (0..1) modulates the source like a
// non-component-alpha mask; op is applied across the whole region, per
// RENDER's dst = op(src IN mask, dst) - including where coverage is 0.

function compositeSpan(server, op, sample, srcX, srcY, mask, dst, dstX, dstY, w, h, coverage, srcPict) {
    const raster = targetRaster(dst);
    const depth = dst.format.depth;
    const W = raster.width;
    const H = raster.height;
    const fac = [0, 0];
    // validate the operator once rather than at every pixel
    if (!knownOp(op))
        throw renderError(server, ERR_PICTOP, op);

    // clip out of the inner loop: `null` is the overwhelmingly common case
    const clip = dst.clip || null;

    const y0 = Math.max(0, dstY);
    const y1 = Math.min(H, dstY + h);
    const x0 = Math.max(0, dstX);
    const x1 = Math.min(W, dstX + w);
    if (y0 >= y1 || x0 >= x1)
        return;

    if (isBlendOp(op)) {
        compositeSpanBlend(op, sample, srcX, srcY, mask, dst, raster, depth,
            dstX, dstY, x0, y0, x1, y1, coverage, clip);
        return;
    }

    if (fastPaths && srcPict && !coverage) {
        const rows = clip ? sortedClip(dst) : null;
        if (!mask) {
            if (compositeSpanFast(op, srcPict, srcX, srcY, raster, depth, dstX, dstY,
                x0, y0, x1, y1, rows))
                return;
        } else if (compositeSpanMasked(op, srcPict, srcX, srcY, mask, raster, depth,
            dstX, dstY, x0, y0, x1, y1, rows)) {
            return;
        }
    }

    const s = [0, 0, 0, 0];
    const m = [0, 0, 0, 0];
    const d = [0, 0, 0, 0];
    for (let Y = y0; Y < y1; Y++) {
        const j = Y - dstY;
        for (let X = x0; X < x1; X++) {
            const i = X - dstX;
            if (clip && !inClip(dst, X, Y))
                continue;
            sample(srcX + i + 0.5, srcY + j + 0.5, s);
            let f = 1;
            if (mask) {
                mask.sample(mask.x + i + 0.5, mask.y + j + 0.5, m);
                f = m[0] / 255;
            }
            if (coverage)
                f *= coverage(i, j);
            const sa = s[0] * f;
            const sr = s[1] * f;
            const sg = s[2] * f;
            const sb = s[3] * f;
            readPx(raster, depth, X, Y, d);
            blendFactors(op, sa / 255, d[0] / 255, fac);
            const fa = fac[0];
            const fb = fac[1];
            writePx(
                raster, depth, X, Y,
                sa * fa + d[0] * fb,
                sr * fa + d[1] * fb,
                sg * fa + d[2] * fb,
                sb * fa + d[3] * fb
            );
        }
    }
}

// compositeSpan's general loop for a blend operator: the same samples,
// through render-blend.js. No fast path takes one, since what a pixel comes to
// depends on both colours and not on a pair of factors.
function compositeSpanBlend(op, sample, srcX, srcY, mask, dst, raster, depth,
    dstX, dstY, x0, y0, x1, y1, coverage, clip) {
    const s = [0, 0, 0, 0];
    const m = [0, 0, 0, 0];
    const d = [0, 0, 0, 0];
    const out = [0, 0, 0, 0];
    for (let Y = y0; Y < y1; Y++) {
        const j = Y - dstY;
        for (let X = x0; X < x1; X++) {
            const i = X - dstX;
            if (clip && !inClip(dst, X, Y))
                continue;
            sample(srcX + i + 0.5, srcY + j + 0.5, s);
            let f = 1;
            if (mask) {
                mask.sample(mask.x + i + 0.5, mask.y + j + 0.5, m);
                f = m[0] / 255;
            }
            if (coverage)
                f *= coverage(i, j);
            if (f !== 1)
                for (let c = 0; c < 4; c++)
                    s[c] *= f;
            readPx(raster, depth, X, Y, d);
            blendPixel(op, s, d, out);
            writePx(raster, depth, X, Y, out[0], out[1], out[2], out[3]);
        }
    }
}

// -------------------------------------------------------------------
// Specialised spans. Each returns true when it handled the region, false to
// fall through to the general loop above; between them they cover what a
// toolkit actually emits — a solid fill and an untransformed blit — where
// the general loop costs six calls and a switch per pixel.
//
// Callers guarantee: no clip, no mask, no coverage, and the destination
// rectangle already intersected with the drawable.

function compositeSpanFast(op, srcPict, srcX, srcY, raster, depth, dstX, dstY, x0, y0, x1, y1, clip) {
    const data = raster.data;
    const W = raster.width;
    // rows are painted as a list of [start, end) intervals: the whole row
    // when unclipped, the clip's merged spans otherwise. That keeps the clip
    // test out of the inner loop without giving up on clipped drawing, which
    // is most of what a toolkit emits (every overflow box, every rounded
    // corner, every scrolling viewport).
    const spans = [];
    const rowSpans = Y => {
        if (!clip) {
            spans.length = 0;
            spans.push(x0, x1);
            return spans;
        }
        return clipRowSpans(clip, Y, x0, x1, spans);
    };

    // (1) constant source: a solid picture, or a 1x1 repeating one.
    // Gradients and larger drawables vary per pixel and fall through.
    const c = constantColorOf(srcPict);
    if (c) {
        const sa = c[0], sr = c[1], sg = c[2], sb = c[3];
        if (depth === 24) {
            // readPx reports alpha 255 for every depth-24 pixel, so with a
            // constant source the factors are constant for the whole span
            const fac = [0, 0];
            blendFactors(op, sa / 255, 1, fac);
            const fa = fac[0], fb = fac[1];
            if (fb === 0) {
                // result is the same value everywhere: fill whole spans
                const px = ((clamp255(sr * fa) << 16) |
                    (clamp255(sg * fa) << 8) | clamp255(sb * fa)) >>> 0;
                for (let Y = y0; Y < y1; Y++) {
                    const sp = rowSpans(Y);
                    for (let k = 0; k < sp.length; k += 2)
                        data.fill(px, Y * W + sp[k], Y * W + sp[k + 1]);
                }
                return true;
            }
            for (let Y = y0; Y < y1; Y++) {
                const row = Y * W;
                const sp = rowSpans(Y);
                for (let k = 0; k < sp.length; k += 2) {
                    for (let X = sp[k]; X < sp[k + 1]; X++) {
                        const p = data[row + X];
                        data[row + X] = ((clamp255(sr * fa + ((p >>> 16) & 0xff) * fb) << 16) |
                            (clamp255(sg * fa + ((p >>> 8) & 0xff) * fb) << 8) |
                            clamp255(sb * fa + (p & 0xff) * fb)) >>> 0;
                    }
                }
            }
            return true;
        }
        if (depth === 32) {
            const fac = [0, 0];
            for (let Y = y0; Y < y1; Y++) {
                const row = Y * W;
                const sp = rowSpans(Y);
                for (let k = 0; k < sp.length; k += 2) {
                    for (let X = sp[k]; X < sp[k + 1]; X++) {
                        const p = data[row + X];
                        const da = (p >>> 24) & 0xff;
                        blendFactors(op, sa / 255, da / 255, fac);
                        const fa = fac[0], fb = fac[1];
                        data[row + X] = ((clamp255(sa * fa + da * fb) << 24) |
                            (clamp255(sr * fa + ((p >>> 16) & 0xff) * fb) << 16) |
                            (clamp255(sg * fa + ((p >>> 8) & 0xff) * fb) << 8) |
                            clamp255(sb * fa + (p & 0xff) * fb)) >>> 0;
                    }
                }
            }
            return true;
        }
        if (depth === 8) {
            // an a8 destination carries alpha only, so only sa matters
            const fac = [0, 0];
            if (constantFactors(op, sa / 255, fac)) {
                const fa = fac[0], fb = fac[1];
                if (fb === 0) {
                    const px = clamp255(sa * fa);
                    for (let Y = y0; Y < y1; Y++) {
                        const sp = rowSpans(Y);
                        for (let k = 0; k < sp.length; k += 2)
                            data.fill(px, Y * W + sp[k], Y * W + sp[k + 1]);
                    }
                    return true;
                }
                for (let Y = y0; Y < y1; Y++) {
                    const row = Y * W;
                    const sp = rowSpans(Y);
                    for (let k = 0; k < sp.length; k += 2)
                        for (let X = sp[k]; X < sp[k + 1]; X++)
                            data[row + X] = clamp255(sa * fa + (data[row + X] & 0xff) * fb);
                }
                return true;
            }
            for (let Y = y0; Y < y1; Y++) {
                const row = Y * W;
                const sp = rowSpans(Y);
                for (let k = 0; k < sp.length; k += 2) {
                    for (let X = sp[k]; X < sp[k + 1]; X++) {
                        const da = data[row + X] & 0xff;
                        blendFactors(op, sa / 255, da / 255, fac);
                        data[row + X] = clamp255(sa * fac[0] + da * fac[1]);
                    }
                }
            }
            return true;
        }
        return false; // depth 1: rare, leave to the general loop
    }

    // (2) untransformed nearest blit between rgb24/rgba32 pictures, with
    // every sampled texel inside the source (so `repeat` cannot apply).
    if (!isDirectSource(srcPict))
        return false;
    const srcRaster = srcPict.drawable.raster;
    const srcDepth = srcPict.format.depth;
    const colourBlit = (srcDepth === 24 || srcDepth === 32) && (depth === 24 || depth === 32);
    // a8 to a8 is its own case: both sides are alpha-only, and it is how a
    // coverage mask gets copied around
    const alphaBlit = srcDepth === 8 && depth === 8;
    if (!colourBlit && !alphaBlit)
        return false;
    const sx0 = srcX + (x0 - dstX);
    const sy0 = srcY + (y0 - dstY);
    if (sx0 < 0 || sy0 < 0 ||
        sx0 + (x1 - x0) > srcRaster.width || sy0 + (y1 - y0) > srcRaster.height)
        return false;

    const sData = srcRaster.data;
    const sW = srcRaster.width;
    // source index of destination (X, Y): srcX/srcY track dstX/dstY one to one
    const sdx = srcX - dstX;
    const sdy = srcY - dstY;

    if (alphaBlit) {
        const table = op === 1 ? null : a8Table(op);
        for (let Y = y0; Y < y1; Y++) {
            const row = Y * W;
            const srow = (Y + sdy) * sW + sdx;
            const sp = rowSpans(Y);
            for (let k = 0; k < sp.length; k += 2) {
                for (let X = sp[k]; X < sp[k + 1]; X++) {
                    const sa = sData[srow + X] & 0xff;
                    if (op === 1) { // Src: a masked copy (the cell's top bits
                        data[row + X] = sa; // are not part of an a8 pixel)
                        continue;
                    }
                    data[row + X] = table[(sa << 8) | (data[row + X] & 0xff)];
                }
            }
        }
        return true;
    }

    // Src between identical layouts is a copy.
    if (op === 1 && srcDepth === depth) {
        for (let Y = y0; Y < y1; Y++) {
            const row = Y * W;
            const srow = (Y + sdy) * sW + sdx;
            const sp = rowSpans(Y);
            for (let k = 0; k < sp.length; k += 2) {
                const xa = sp[k], xb = sp[k + 1];
                if (depth === 32) {
                    // every bit is meaningful, so this is a memcpy
                    data.set(sData.subarray(srow + xa, srow + xb), row + xa);
                } else {
                    // depth 24: the top byte has to stay 0 (see the
                    // pixel-model note at the top of this file), and a source
                    // raster can carry junk up there from a core-protocol
                    // write with a wide foreground value
                    for (let X = xa; X < xb; X++)
                        data[row + X] = sData[srow + X] & 0xffffff;
                }
            }
        }
        return true;
    }

    const fac = [0, 0];
    for (let Y = y0; Y < y1; Y++) {
        const row = Y * W;
        const srow = (Y + sdy) * sW + sdx;
        const sp = rowSpans(Y);
        for (let k = 0; k < sp.length; k += 2) {
            for (let X = sp[k]; X < sp[k + 1]; X++) {
                const spx = sData[srow + X];
                const sa = srcDepth === 32 ? (spx >>> 24) & 0xff : 255;
                const p = data[row + X];
                const da = depth === 32 ? (p >>> 24) & 0xff : 255;
                blendFactors(op, sa / 255, da / 255, fac);
                const fa = fac[0], fb = fac[1];
                const a = clamp255(sa * fa + da * fb);
                const r = clamp255(((spx >>> 16) & 0xff) * fa + ((p >>> 16) & 0xff) * fb);
                const g = clamp255(((spx >>> 8) & 0xff) * fa + ((p >>> 8) & 0xff) * fb);
                const b = clamp255((spx & 0xff) * fa + (p & 0xff) * fb);
                data[row + X] = depth === 32
                    ? ((a << 24) | (r << 16) | (g << 8) | b) >>> 0
                    : ((r << 16) | (g << 8) | b) >>> 0;
            }
        }
    }
    return true;
}

// -------------------------------------------------------------------
// Source through an a8 coverage mask — how a toolkit draws every
// antialiased shape and every run of text: rasterise coverage into an a8
// picture once, then composite the paint through it. The general loop pays
// two sampler calls per pixel for this; here the mask is read straight out
// of its raster and the source is either one colour or a matching blit.
//
// Restricted to what is actually emitted: a depth-8 mask with no transform
// or resampling filter, entirely inside its own raster, and a destination
// of depth 24 or 32. Anything else returns false for the general loop.

function compositeSpanMasked(op, srcPict, srcX, srcY, mask, raster, depth,
    dstX, dstY, x0, y0, x1, y1, clip) {
    const maskPict = mask.pict;
    if (!maskPict || maskPict.format.depth !== 8 || !isDirectSource(maskPict))
        return false;
    if (depth !== 24 && depth !== 32)
        return false;

    const mRaster = maskPict.drawable.raster;
    const mx0 = mask.x + (x0 - dstX);
    const my0 = mask.y + (y0 - dstY);
    if (mx0 < 0 || my0 < 0 ||
        mx0 + (x1 - x0) > mRaster.width || my0 + (y1 - y0) > mRaster.height)
        return false;

    // the source: one colour, or a blit lined up with the destination
    const solid = constantColorOf(srcPict);
    let sData = null, sW = 0, sdx = 0, sdy = 0, srcDepth = 0;
    if (!solid) {
        if (!isDirectSource(srcPict))
            return false;
        srcDepth = srcPict.format.depth;
        if (srcDepth !== 24 && srcDepth !== 32)
            return false;
        const sRaster = srcPict.drawable.raster;
        const sx0 = srcX + (x0 - dstX);
        const sy0 = srcY + (y0 - dstY);
        if (sx0 < 0 || sy0 < 0 ||
            sx0 + (x1 - x0) > sRaster.width || sy0 + (y1 - y0) > sRaster.height)
            return false;
        sData = sRaster.data;
        sW = sRaster.width;
        sdx = srcX - dstX;
        sdy = srcY - dstY;
    }

    const data = raster.data;
    const W = raster.width;
    const mData = mRaster.data;
    const mW = mRaster.width;
    const mdx = mask.x - dstX;
    const mdy = mask.y - dstY;
    const spans = [];
    const fac = [0, 0];
    // Over is nearly every masked composite a toolkit sends: a glyph run, an
    // antialiased edge, a clip. Its factors are written out rather than asked
    // of blendFactors a pixel at a time, and where the mask is 0 it leaves
    // the pixel as it was, which is most of a glyph mask.
    const over = op === 3;

    for (let Y = y0; Y < y1; Y++) {
        const row = Y * W;
        const mrow = (Y + mdy) * mW + mdx;
        const srow = solid ? 0 : (Y + sdy) * sW + sdx;
        let sp;
        if (clip) {
            sp = clipRowSpans(clip, Y, x0, x1, spans);
        } else {
            spans.length = 0;
            spans.push(x0, x1);
            sp = spans;
        }
        for (let k = 0; k < sp.length; k += 2) {
            for (let X = sp[k]; X < sp[k + 1]; X++) {
                const m = mData[mrow + X] & 0xff;
                if (m === 0 && over) {
                    // dst * (1 - 0) + 0: the same pixel, which at depth 24
                    // is its colour bits alone, as the write below would be
                    if (depth === 24)
                        data[row + X] = (data[row + X] & 0xffffff) >>> 0;
                    continue;
                }
                const f = m / 255;
                let sa, sr, sg, sb;
                if (solid) {
                    sa = solid[0] * f;
                    sr = solid[1] * f;
                    sg = solid[2] * f;
                    sb = solid[3] * f;
                } else {
                    const spx = sData[srow + X];
                    sa = (srcDepth === 32 ? (spx >>> 24) & 0xff : 255) * f;
                    sr = ((spx >>> 16) & 0xff) * f;
                    sg = ((spx >>> 8) & 0xff) * f;
                    sb = (spx & 0xff) * f;
                }
                const p = data[row + X];
                const da = depth === 32 ? (p >>> 24) & 0xff : 255;
                let fa, fb;
                if (over) {
                    fa = 1;
                    fb = 1 - sa / 255;
                } else {
                    blendFactors(op, sa / 255, da / 255, fac);
                    fa = fac[0];
                    fb = fac[1];
                }
                const r = clamp255(sr * fa + ((p >>> 16) & 0xff) * fb);
                const g = clamp255(sg * fa + ((p >>> 8) & 0xff) * fb);
                const b = clamp255(sb * fa + (p & 0xff) * fb);
                data[row + X] = depth === 32
                    ? ((clamp255(sa * fa + da * fb) << 24) | (r << 16) | (g << 8) | b) >>> 0
                    : ((r << 16) | (g << 8) | b) >>> 0;
            }
        }
    }
    return true;
}

// -------------------------------------------------------------------
// request handlers

function createPicture(server, client, body) {
    const pid = body.readUInt32LE(0);
    const drawable = server.getDrawable(body.readUInt32LE(4));
    const format = formats.get(body.readUInt32LE(8));
    if (!format)
        throw renderError(server, ERR_PICTFORMAT, body.readUInt32LE(8));
    if (format.depth !== drawable.depth)
        throw new XError(codes.Match, drawable.id);
    server.checkIdFree(client, pid);
    const pict = {
        type: 'picture',
        id: pid,
        owner: client,
        kind: 'drawable',
        drawable,
        format,
        repeat: 0,
        componentAlpha: 0,
        polyEdge: POLY_EDGE_DEFAULT,
        transform: null,
        filter: 'nearest',
        filterParams: null,
        clip: null
    };
    applyPictureValues(pict, body, 12);
    server.resources.set(pid, pict);
}

// renderproto gives a picture Smooth edges by default, but the X.Org server
// has always given it Sharp ones (SetPictureToDefaults), so a shape drawn
// with no maskFormat comes out aliased there unless the destination asks
// for Smooth. Matched here.
const POLY_EDGE_SHARP = 0;
const POLY_EDGE_DEFAULT = POLY_EDGE_SHARP;

// CreatePicture/ChangePicture LISTofVALUE, in the protocol's bit order.
// Only repeat, clipMask=None (clears the clip list), polyEdge and
// componentAlpha affect rendering here; polyMode (both modes rasterize
// Precise, as pixman does), alpha-map and pixmap clip-mask values are
// accepted and ignored.
function applyPictureValues(pict, body, maskOff) {
    const mask = body.readUInt32LE(maskOff);
    let off = maskOff + 4;
    for (let bit = 0; bit < 13; bit++) {
        if (!(mask & (1 << bit)))
            continue;
        if (bit === 0)
            pict.repeat = body.readUInt8(off);
        else if (bit === 6 && body.readUInt32LE(off) === 0)
            pict.clip = null; // clipMask None
        else if (bit === 9)
            pict.polyEdge = body.readUInt8(off);
        else if (bit === 12)
            pict.componentAlpha = body.readUInt8(off);
        off += 4;
    }
}

function setPictureClipRectangles(server, body) {
    const pict = getPicture(server, body.readUInt32LE(0));
    const ox = body.readInt16LE(4);
    const oy = body.readInt16LE(6);
    const rects = [];
    for (let off = 8; off + 8 <= body.length; off += 8)
        rects.push({
            x: ox + body.readInt16LE(off),
            y: oy + body.readInt16LE(off + 2),
            width: body.readUInt16LE(off + 4),
            height: body.readUInt16LE(off + 6)
        });
    pict.clip = rects;
}

function queryPictFormats(server, client) {
    // 4 formats + one screen section binding the root visual to rgb24 +
    // one subpixel entry. The client handshake only walks the format list,
    // but the sections are emitted per spec for other consumers.
    const nFormats = FORMAT_LIST.length;
    const screenBytes = 8 /* nDepth+fallback */ + 8 /* one PICTDEPTH */ + 8; /* one PICTVISUAL */
    const payload = nFormats * 28 + screenBytes + 4;
    const b = client.startReply(payload / 4, 0);
    b.writeUInt32LE(nFormats, 8);
    b.writeUInt32LE(1, 12);  // screens
    b.writeUInt32LE(1, 16);  // depths
    b.writeUInt32LE(1, 20);  // visuals
    b.writeUInt32LE(1, 24);  // subpixel entries
    let o = 32;
    for (const f of FORMAT_LIST) {
        b.writeUInt32LE(f.id, o);
        b.writeUInt8(1, o + 4);        // type: Direct
        b.writeUInt8(f.depth, o + 5);
        b.writeUInt16LE(f.r[0], o + 8);
        b.writeUInt16LE(f.r[1], o + 10);
        b.writeUInt16LE(f.g[0], o + 12);
        b.writeUInt16LE(f.g[1], o + 14);
        b.writeUInt16LE(f.b[0], o + 16);
        b.writeUInt16LE(f.b[1], o + 18);
        b.writeUInt16LE(f.a[0], o + 20);
        b.writeUInt16LE(f.a[1], o + 22);
        b.writeUInt32LE(0, o + 24);    // colormap: None
        o += 28;
    }
    // PICTSCREEN: one depth (24) with the root visual bound to rgb24
    b.writeUInt32LE(1, o);                          // nDepth
    b.writeUInt32LE(RGB24_ID, o + 4);               // fallback format
    b.writeUInt8(24, o + 8);                        // PICTDEPTH.depth
    b.writeUInt16LE(1, o + 10);                     // nPictVisuals
    b.writeUInt32LE(server.rootVisual >>> 0, o + 16);
    b.writeUInt32LE(RGB24_ID, o + 20);
    o += 24;
    b.writeUInt32LE(0, o);                          // subpixel: Unknown
    client.send(b);
}

function queryFilters(client) {
    const names = ['nearest', 'bilinear', 'convolution', 'fast', 'good', 'best'];
    let strBytes = 0;
    for (const n of names)
        strBytes += 1 + n.length;
    const payload = pad4(names.length * 2 + strBytes);
    const b = client.startReply(payload / 4, 0);
    b.writeUInt32LE(names.length, 8);  // aliases (one per filter, none set)
    b.writeUInt32LE(names.length, 12); // filters
    let o = 32;
    for (let i = 0; i < names.length; i++) {
        b.writeUInt16LE(0xffff, o);
        o += 2;
    }
    for (const n of names) {
        b.writeUInt8(n.length, o++);
        b.write(n, o, 'latin1');
        o += n.length;
    }
    client.send(b);
}

function composite(server, body) {
    const op = body.readUInt8(0);
    const src = getPicture(server, body.readUInt32LE(4));
    const maskId = body.readUInt32LE(8);
    const dst = getPicture(server, body.readUInt32LE(12));
    const srcX = body.readInt16LE(16);
    const srcY = body.readInt16LE(18);
    const maskX = body.readInt16LE(20);
    const maskY = body.readInt16LE(22);
    const dstX = body.readInt16LE(24);
    const dstY = body.readInt16LE(26);
    const w = body.readUInt16LE(28);
    const h = body.readUInt16LE(30);
    // `pict` rides along so compositeSpanMasked can read a plain a8 mask
    // straight out of its raster instead of going through the sampler
    const maskPict = maskId ? getPicture(server, maskId) : null;
    const mask = maskPict
        ? { sample: makeSampler(maskPict), x: maskX, y: maskY, pict: maskPict }
        : null;
    compositeSpan(server, op, makeSampler(src), srcX, srcY, mask, dst, dstX, dstY, w, h, null, src);
    damage(server, dst);
}

function fillRectangles(server, body) {
    const op = body.readUInt8(0);
    const dst = getPicture(server, body.readUInt32LE(4));
    const color = readColor(body, 8);
    const raster = targetRaster(dst);
    const depth = dst.format.depth;
    const d = [0, 0, 0, 0];
    const fac = [0, 0];
    if (!knownOp(op))
        throw renderError(server, ERR_PICTOP, op);
    const clip = dst.clip || null;
    const data = raster.data;
    const W = raster.width;
    const blend = isBlendOp(op);
    const out = [0, 0, 0, 0];

    // A depth-24 destination reads back alpha 255 everywhere, and the fill
    // colour is one constant, so the blend factors hold for the whole
    // rectangle. When the destination contributes nothing (Src, Clear, In,
    // Out) every pixel gets the same value and the row is a memset — which
    // is what a window background, a panel and a button face all are.
    let solidPx = -1;
    if (blend) {
        // what a blend makes of the colour depends on the destination's
    } else if (fastPaths && depth === 24) {
        blendFactors(op, color[0] / 255, 1, fac);
        if (fac[1] === 0)
            solidPx = ((clamp255(color[1] * fac[0]) << 16) |
                (clamp255(color[2] * fac[0]) << 8) | clamp255(color[3] * fac[0])) >>> 0;
    } else if (fastPaths && depth === 8 && constantFactors(op, color[0] / 255, fac) &&
        fac[1] === 0) {
        // an a8 picture holds alpha only, so a constant-factor operator that
        // ignores the destination writes one value everywhere. Clearing and
        // filling coverage masks is a big share of a toolkit's traffic.
        solidPx = clamp255(color[0] * fac[0]);
    }
    const sorted = solidPx >= 0 && clip ? sortedClip(dst) : null;
    const spans = [];

    for (let off = 16; off + 8 <= body.length; off += 8) {
        const rx = body.readInt16LE(off);
        const ry = body.readInt16LE(off + 2);
        const rw = body.readUInt16LE(off + 4);
        const rh = body.readUInt16LE(off + 6);
        const x0 = Math.max(0, rx);
        const y0 = Math.max(0, ry);
        const x1 = Math.min(W, rx + rw);
        const y1 = Math.min(raster.height, ry + rh);
        if (solidPx >= 0) {
            for (let Y = y0; Y < y1; Y++) {
                if (!sorted) {
                    data.fill(solidPx, Y * W + x0, Y * W + x1);
                    continue;
                }
                const sp = clipRowSpans(sorted, Y, x0, x1, spans);
                for (let k = 0; k < sp.length; k += 2)
                    data.fill(solidPx, Y * W + sp[k], Y * W + sp[k + 1]);
            }
            continue;
        }
        for (let Y = y0; Y < y1; Y++) {
            for (let X = x0; X < x1; X++) {
                if (clip && !inClip(dst, X, Y))
                    continue;
                readPx(raster, depth, X, Y, d);
                if (blend) {
                    blendPixel(op, color, d, out);
                    writePx(raster, depth, X, Y, out[0], out[1], out[2], out[3]);
                    continue;
                }
                blendFactors(op, color[0] / 255, d[0] / 255, fac);
                const fa = fac[0];
                const fb = fac[1];
                writePx(
                    raster, depth, X, Y,
                    color[0] * fa + d[0] * fb,
                    color[1] * fa + d[1] * fb,
                    color[2] * fa + d[2] * fb,
                    color[3] * fa + d[3] * fb
                );
            }
        }
    }
    damage(server, dst);
}

// ---------------------------------------------------------------------
// Trapezoids, Triangles, TriStrip, TriFan and AddTraps, as fb hands them to
// pixman (fbTrapezoids, fbTriangles, fbShapes, fbAddTraps), rasterized by
// lib/render-raster.js.

// `count` FIXED values from `off`, as the int32s they are
function readFixed(body, off, count) {
    const out = new Int32Array(count);
    for (let i = 0; i < count; i++)
        out[i] = body.readInt32LE(off + i * 4);
    return out;
}

const int16 = v => (v << 16) >> 16;

// The depth of the mask a request rasterizes into, from its maskFormat's
// alpha as fbShapes picks it: 1 bit is a1, anything else (rgb24's none
// included) a8. null for None.
function maskFormatBits(server, id) {
    if (id === 0)
        return null;
    const format = formats.get(id);
    if (!format)
        throw renderError(server, ERR_PICTFORMAT, id);
    return format.a[1] === 1 ? 1 : 8;
}

/**
 * pixman_composite_trapezoids: rasterize `traps` (ten FIXED each, in the
 * Trapezoids request's layout) into a temporary mask of `bits` and
 * composite `src` through it with `op`. The mask covers the trapezoids'
 * extents for an operator a transparent source has no effect with, and the
 * whole destination otherwise. Only its part on the destination is
 * stored, as a window onto it, so every shape is still clipped where pixman
 * clips it — a shape's top above the destination is not its top in the
 * mask. Destination (X, Y) samples the source at (X + xSrc, Y + ySrc).
 */
function compositeTrapezoids(server, op, src, xSrc, ySrc, dst, bits, traps) {
    const raster = targetRaster(dst);
    const W = raster.width;
    const H = raster.height;
    const box = ZERO_SRC_HAS_NO_EFFECT[op] || isBlendOp(op)
        ? renderRaster.trapezoidExtents(traps)
        : { x1: 0, y1: 0, x2: W, y2: H };
    if (!box)
        return;
    const x0 = Math.max(box.x1, 0);
    const y0 = Math.max(box.y1, 0);
    const w = Math.min(box.x2, W) - x0;
    const h = Math.min(box.y2, H) - y0;
    if (w <= 0 || h <= 0)
        return;
    const data = new Uint8Array(w * h);
    renderRaster.addTrapezoids({
        data,
        width: box.x2 - box.x1,
        height: box.y2 - box.y1,
        bits,
        window: { x: x0 - box.x1, y: y0 - box.y1, width: w, height: h }
    }, -box.x1, -box.y1, traps);
    const full = bits === 1 ? 1 : 255;
    if (fastPaths && compositeCoverageConstant(op, src, dst, raster, x0, y0, x0 + w, y0 + h, data, w, full)) {
        damage(server, dst);
        return;
    }
    compositeSpan(
        server, op, makeSampler(src), x0 + xSrc, y0 + ySrc,
        null, dst, x0, y0, w, h,
        (i, j) => data[j * w + i] / full
    );
    damage(server, dst);
}

// A constant source through a coverage mask, with Over or Add: every
// antialiased fill and stroke a toolkit sends as trapezoids or triangles, and
// every clip path it rasterises into an a8 mask by adding them up. The
// general loop calls a sampler, a coverage function, readPx, blendFactors and
// writePx for each pixel of the shapes' box, and most of that box is coverage
// 0 — a thin stroke's, or a clip mask the size of the window — where both
// operators leave the pixel as it was. Elsewhere this is the general loop's
// arithmetic in its order, so what lands is the same to the bit
// (test/xserver/render-fastpath.js). `mask` is the coverage of
// [x0, x1) x [y0, y1), `mw` to a row, out of `full`.
function compositeCoverageConstant(op, srcPict, dst, raster, x0, y0, x1, y1, mask, mw, full) {
    // Over: Fa = 1, Fb = 1 - as. Add: Fa = 1, Fb = 1. With no coverage the
    // source is 0, and both give dst.
    if (op !== 3 && op !== 12)
        return false;
    const depth = dst.format.depth;
    if (depth !== 8 && depth !== 24 && depth !== 32)
        return false;
    const c = constantColorOf(srcPict);
    if (!c)
        return false;
    const add = op === 12;
    const clip = dst.clip ? sortedClip(dst) : null;
    const data = raster.data;
    const W = raster.width;
    const spans = [];
    for (let Y = y0; Y < y1; Y++) {
        const row = Y * W;
        const crow = (Y - y0) * mw - x0;
        let sp;
        if (clip) {
            sp = clipRowSpans(clip, Y, x0, x1, spans);
        } else {
            spans.length = 0;
            spans.push(x0, x1);
            sp = spans;
        }
        for (let k = 0; k < sp.length; k += 2) {
            for (let X = sp[k]; X < sp[k + 1]; X++) {
                const f = mask[crow + X] / full;
                const p = data[row + X];
                if (f === 0) {
                    // dst again, as writePx stores it: the colour bits at
                    // depth 24, the alpha byte at depth 8 (a core request can
                    // leave bits above them)
                    if (depth === 24)
                        data[row + X] = (p & 0xffffff) >>> 0;
                    else if (depth === 8)
                        data[row + X] = p & 0xff;
                    continue;
                }
                const sa = c[0] * f;
                const fb = add ? 1 : 1 - sa / 255;
                if (depth === 8) {
                    data[row + X] = clamp255(sa * 1 + (p & 0xff) * fb);
                    continue;
                }
                const r = clamp255(c[1] * f * 1 + ((p >>> 16) & 0xff) * fb);
                const g = clamp255(c[2] * f * 1 + ((p >>> 8) & 0xff) * fb);
                const b = clamp255(c[3] * f * 1 + (p & 0xff) * fb);
                data[row + X] = depth === 32
                    ? ((clamp255(sa * 1 + ((p >>> 24) & 0xff) * fb) << 24) |
                        (r << 16) | (g << 8) | b) >>> 0
                    : ((r << 16) | (g << 8) | b) >>> 0;
            }
        }
    }
    return true;
}

/**
 * fbShapes: `traps` holds `per` trapezoids for each shape. With a
 * maskFormat all of them go into one mask; with None each shape is
 * composited by itself, through an a8 mask, or an a1 one when the
 * destination's polyEdge is Sharp.
 */
function compositeShapes(server, op, src, xSrc, ySrc, dst, maskFormat, traps, per) {
    const bits = maskFormatBits(server, maskFormat);
    if (bits) {
        compositeTrapezoids(server, op, src, xSrc, ySrc, dst, bits, traps);
        return;
    }
    const each = dst.polyEdge === POLY_EDGE_SHARP ? 1 : 8;
    for (let i = 0; i < traps.length; i += per * 10)
        compositeTrapezoids(server, op, src, xSrc, ySrc, dst, each, traps.subarray(i, i + per * 10));
}

function checkOp(server, op) {
    if (!knownOp(op))
        throw renderError(server, ERR_PICTOP, op);
}

// Trapezoids (10): top and bottom, and each side the line through two points
function trapezoids(server, body) {
    const op = body.readUInt8(0);
    const src = getPicture(server, body.readUInt32LE(4));
    const dst = getPicture(server, body.readUInt32LE(8));
    const maskFormat = body.readUInt32LE(12);
    checkOp(server, op);
    maskFormatBits(server, maskFormat);
    const n = Math.floor((body.length - 20) / 40);
    if (n === 0)
        return;
    const traps = readFixed(body, 20, n * 10);
    // the source is registered to the first trapezoid's left line's first
    // point, in the request's INT16
    compositeShapes(server, op, src,
        int16(body.readInt16LE(16) - (traps[2] >> 16)),
        int16(body.readInt16LE(18) - (traps[3] >> 16)),
        dst, maskFormat, traps, 1);
}

// Triangles (11), TriStrip (12) and TriFan (13): a list of triangles, a
// strip or a fan of them, each rasterized as two trapezoids
function triangleRequest(server, body, mode) {
    const op = body.readUInt8(0);
    const src = getPicture(server, body.readUInt32LE(4));
    const dst = getPicture(server, body.readUInt32LE(8));
    const maskFormat = body.readUInt32LE(12);
    checkOp(server, op);
    maskFormatBits(server, maskFormat);
    let tris;
    if (mode === 'list') {
        tris = readFixed(body, 20, Math.floor((body.length - 20) / 24) * 6);
    } else {
        const points = readFixed(body, 20, Math.floor((body.length - 20) / 8) * 2);
        tris = mode === 'strip'
            ? renderRaster.stripToTriangles(points)
            : renderRaster.fanToTriangles(points);
    }
    if (tris.length === 0)
        return;
    // the source is registered to the first triangle's first point
    compositeShapes(server, op, src,
        int16(body.readInt16LE(16) - (tris[0] >> 16)),
        int16(body.readInt16LE(18) - (tris[1] >> 16)),
        dst, maskFormat, renderRaster.trianglesToTrapezoids(tris), 2);
}

// AddTraps (32): pixman_add_traps straight into the picture. pixman only
// rasterizes into an alpha-only image, so a picture of depth 24 or 32 is
// left as it is, and fb hands it the picture without its clip.
function addTraps(server, body) {
    const pict = getPicture(server, body.readUInt32LE(0));
    const raster = targetRaster(pict);
    const depth = pict.format.depth;
    const n = Math.floor((body.length - 8) / 24);
    if (n === 0 || (depth !== 8 && depth !== 1))
        return;
    renderRaster.addTraps(
        { data: raster.data, width: raster.width, height: raster.height, bits: depth },
        body.readInt16LE(4), body.readInt16LE(6), readFixed(body, 8, n * 6));
    damage(server, pict);
}

function setPictureTransform(server, body) {
    const pict = getPicture(server, body.readUInt32LE(0));
    const m = new Array(9);
    let identity = true;
    for (let i = 0; i < 9; i++) {
        m[i] = body.readInt32LE(4 + i * 4) / FIXED;
        const expect = i === 0 || i === 4 || i === 8 ? 1 : 0;
        if (m[i] !== expect)
            identity = false;
    }
    pict.transform = identity ? null : m;
}

function setPictureFilter(server, body) {
    const pict = getPicture(server, body.readUInt32LE(0));
    const nameLen = body.readUInt16LE(4);
    const name = body.toString('latin1', 8, 8 + nameLen);
    const known = ['nearest', 'bilinear', 'convolution', 'fast', 'good', 'best', 'binomial', 'gaussian'];
    if (!known.includes(name))
        throw new XError(codes.Value, 0);
    const params = [];
    for (let off = 8 + pad4(nameLen); off + 4 <= body.length; off += 4)
        params.push(body.readInt32LE(off) / FIXED);
    pict.filter = name;
    pict.filterParams = params.length ? params : null;
}

function readStops(body, off) {
    const n = body.readUInt32LE(off);
    const stops = [];
    const colorsOff = off + 4 + n * 4;
    for (let i = 0; i < n; i++) {
        stops.push({
            offset: body.readInt32LE(off + 4 + i * 4) / FIXED,
            color: readColor(body, colorsOff + i * 8)
        });
    }
    return stops;
}

function createSourcePicture(server, client, pid, props) {
    server.checkIdFree(client, pid);
    server.resources.set(pid, Object.assign({
        type: 'picture',
        id: pid,
        owner: client,
        drawable: null,
        format: FORMAT_LIST[0], // sources behave as rgba32
        repeat: 0,
        componentAlpha: 0,
        transform: null,
        filter: 'nearest',
        filterParams: null,
        clip: null
    }, props));
}

function addGlyphs(server, body) {
    const gs = getGlyphset(server, body.readUInt32LE(0));
    const n = body.readUInt32LE(4);
    const idsOff = 8;
    const infoOff = idsOff + n * 4;
    let imgOff = infoOff + n * 12;
    for (let i = 0; i < n; i++) {
        const id = body.readUInt32LE(idsOff + i * 4);
        const o = infoOff + i * 12;
        const width = body.readUInt16LE(o);
        const height = body.readUInt16LE(o + 2);
        const stride = pad4(width); // a8 scanlines are 4-byte padded on the wire
        const len = stride * height;
        if (imgOff + len > body.length)
            throw new XError(codes.Length, len);
        const data = new Uint8Array(len);
        data.set(body.subarray(imgOff, imgOff + len));
        gs.glyphs.set(id, {
            width,
            height,
            stride,
            x: body.readInt16LE(o + 4),
            y: body.readInt16LE(o + 6),
            offX: body.readInt16LE(o + 8),
            offY: body.readInt16LE(o + 10),
            data
        });
        imgOff += len;
    }
}

function compositeGlyphs(server, body, idBytes) {
    const op = body.readUInt8(0);
    const src = getPicture(server, body.readUInt32LE(4));
    const dst = getPicture(server, body.readUInt32LE(8));
    // maskFormat (offset 12): each glyph is composited individually, which
    // is identical for Over/opaque-src draws and avoids a second coverage
    // pass
    let gs = getGlyphset(server, body.readUInt32LE(16));
    const srcX = body.readInt16LE(20);
    const srcY = body.readInt16LE(22);

    const raster = targetRaster(dst);
    const depth = dst.format.depth;
    const W = raster.width;
    const H = raster.height;
    const sample = makeSampler(src);
    const s = [0, 0, 0, 0];
    const d = [0, 0, 0, 0];
    const fac = [0, 0];
    if (!knownOp(op))
        throw renderError(server, ERR_PICTOP, op);
    const blend = isBlendOp(op);
    const out = [0, 0, 0, 0];

    let penX = 0;
    let penY = 0;
    let srcOffX = 0; // srcX/srcY align the source with the first glyph origin
    let srcOffY = 0;
    let first = true;

    let off = 24;
    while (off + 8 <= body.length) {
        const n = body.readUInt8(off);
        if (n === 255) { // glyphset switch elt
            gs = getGlyphset(server, body.readUInt32LE(off + 8));
            off += 12;
            continue;
        }
        penX += body.readInt16LE(off + 4);
        penY += body.readInt16LE(off + 6);
        off += 8;
        for (let k = 0; k < n; k++) {
            const id =
                idBytes === 1 ? body.readUInt8(off + k) :
                idBytes === 2 ? body.readUInt16LE(off + k * 2) :
                body.readUInt32LE(off + k * 4);
            const g = gs.glyphs.get(id);
            if (!g)
                throw renderError(server, ERR_GLYPH, id);
            if (first) {
                first = false;
                srcOffX = srcX - penX;
                srcOffY = srcY - penY;
            }
            // glyph image origin: pen - (info.x, info.y)
            const gx = penX - g.x;
            const gy = penY - g.y;
            for (let row = 0; row < g.height; row++) {
                const Y = gy + row;
                if (Y < 0 || Y >= H)
                    continue;
                for (let col = 0; col < g.width; col++) {
                    const X = gx + col;
                    if (X < 0 || X >= W || !inClip(dst, X, Y))
                        continue;
                    const c = g.data[row * g.stride + col];
                    if (c === 0 && (op === 3 || op === 12 || blend))
                        continue; // Over/Add/a blend: no-op
                    const f = c / 255;
                    sample(X + srcOffX + 0.5, Y + srcOffY + 0.5, s);
                    readPx(raster, depth, X, Y, d);
                    if (blend) {
                        for (let k2 = 0; k2 < 4; k2++)
                            s[k2] *= f;
                        blendPixel(op, s, d, out);
                        writePx(raster, depth, X, Y, out[0], out[1], out[2], out[3]);
                        continue;
                    }
                    blendFactors(op, (s[0] * f) / 255, d[0] / 255, fac);
                    const fa = fac[0];
                    const fb = fac[1];
                    writePx(
                        raster, depth, X, Y,
                        s[0] * f * fa + d[0] * fb,
                        s[1] * f * fa + d[1] * fb,
                        s[2] * f * fa + d[2] * fb,
                        s[3] * f * fa + d[3] * fb
                    );
                }
            }
            penX += g.offX;
            penY += g.offY;
        }
        off += pad4(n * idBytes);
    }
    damage(server, dst);
}

// CreateCursor (27): snapshot the ARGB32 source picture so the backing
// pixmap can be freed. The JS server has no visible cursor; the resource
// exists so core requests (ChangeWindowAttributes cursor, FreeCursor) and
// clients that define cursors keep working.
function createCursor(server, client, body) {
    const cid = body.readUInt32LE(0);
    const src = getPicture(server, body.readUInt32LE(4));
    const raster = targetRaster(src);
    server.checkIdFree(client, cid);
    server.resources.set(cid, {
        type: 'cursor',
        id: cid,
        owner: client,
        width: raster.width,
        height: raster.height,
        x: body.readUInt16LE(8),
        y: body.readUInt16LE(10),
        pixels: raster.data.slice()
    });
}

function createAnimCursor(server, client, body) {
    const cid = body.readUInt32LE(0);
    const frames = [];
    for (let off = 4; off + 8 <= body.length; off += 8) {
        const xid = body.readUInt32LE(off);
        const cursor = server.resources.get(xid);
        if (!cursor || cursor.type !== 'cursor')
            throw new XError(codes.Cursor, xid);
        frames.push({ cursor: xid, delay: body.readUInt32LE(off + 4) });
    }
    server.checkIdFree(client, cid);
    server.resources.set(cid, { type: 'cursor', id: cid, owner: client, frames });
}

module.exports = {
    name: 'RENDER',
    eventsCount: 0,
    errorsCount: 5, // PictFormat, Picture, PictOp, GlyphSet, Glyph

    init(server, extInfo) {
        firstErrors.set(server, extInfo.firstError);
    },

    // Test hook, not protocol API: turning the specialised spans off makes
    // the compositor take the general per-pixel loop for everything, so a
    // test can render the same scene both ways and diff the rasters.
    _setFastPaths(on) {
        fastPaths = !!on;
    },

    handleRequest(server, client, minor, body) {
        switch (minor) {
            case 0: { // QueryVersion -> 0.11
                const b = client.startReply(0, 0);
                b.writeUInt32LE(0, 8);
                b.writeUInt32LE(11, 12);
                client.send(b);
                return;
            }
            case 1: // QueryPictFormats
                return queryPictFormats(server, client);
            case 2: // QueryPictIndexValues: no indexed formats on this server
                throw new XError(codes.Match, body.readUInt32LE(0));
            case 4: // CreatePicture
                return createPicture(server, client, body);
            case 5: { // ChangePicture
                const pict = getPicture(server, body.readUInt32LE(0));
                applyPictureValues(pict, body, 4);
                return;
            }
            case 6: // SetPictureClipRectangles
                return setPictureClipRectangles(server, body);
            case 7: { // FreePicture
                const pict = getPicture(server, body.readUInt32LE(0));
                server.resources.delete(pict.id);
                return;
            }
            case 8: // Composite
                return composite(server, body);
            case 10: // Trapezoids
                return trapezoids(server, body);
            case 11: // Triangles
                return triangleRequest(server, body, 'list');
            case 12: // TriStrip
                return triangleRequest(server, body, 'strip');
            case 13: // TriFan
                return triangleRequest(server, body, 'fan');
            case 17: { // CreateGlyphSet
                const gsid = body.readUInt32LE(0);
                const format = formats.get(body.readUInt32LE(4));
                if (!format)
                    throw renderError(server, ERR_PICTFORMAT, body.readUInt32LE(4));
                if (format.depth !== 8)
                    throw new XError(codes.Match, format.id); // a8 only
                server.checkIdFree(client, gsid);
                server.resources.set(gsid, {
                    type: 'glyphset',
                    id: gsid,
                    owner: client,
                    glyphs: new Map()
                });
                return;
            }
            case 18: { // ReferenceGlyphSet: new id sharing the same glyphs
                const gsid = body.readUInt32LE(0);
                const existing = getGlyphset(server, body.readUInt32LE(4));
                server.checkIdFree(client, gsid);
                server.resources.set(gsid, {
                    type: 'glyphset',
                    id: gsid,
                    owner: client,
                    glyphs: existing.glyphs
                });
                return;
            }
            case 19: { // FreeGlyphSet
                const gs = getGlyphset(server, body.readUInt32LE(0));
                server.resources.delete(gs.id);
                return;
            }
            case 20: // AddGlyphs
                return addGlyphs(server, body);
            case 22: { // FreeGlyphs
                const gs = getGlyphset(server, body.readUInt32LE(0));
                for (let off = 4; off + 4 <= body.length; off += 4)
                    gs.glyphs.delete(body.readUInt32LE(off));
                return;
            }
            case 23: // CompositeGlyphs8
                return compositeGlyphs(server, body, 1);
            case 24: // CompositeGlyphs16
                return compositeGlyphs(server, body, 2);
            case 25: // CompositeGlyphs32
                return compositeGlyphs(server, body, 4);
            case 26: // FillRectangles
                return fillRectangles(server, body);
            case 27: // CreateCursor
                return createCursor(server, client, body);
            case 28: // SetPictureTransform
                return setPictureTransform(server, body);
            case 29: // QueryFilters
                return queryFilters(client);
            case 30: // SetPictureFilter
                return setPictureFilter(server, body);
            case 31: // CreateAnimCursor
                return createAnimCursor(server, client, body);
            case 32: // AddTraps
                return addTraps(server, body);
            case 33: // CreateSolidFill
                return createSourcePicture(server, client, body.readUInt32LE(0), {
                    kind: 'solid',
                    color: readColor(body, 4)
                });
            case 34: // CreateLinearGradient
                return createSourcePicture(server, client, body.readUInt32LE(0), {
                    kind: 'linear',
                    p1: [body.readInt32LE(4) / FIXED, body.readInt32LE(8) / FIXED],
                    p2: [body.readInt32LE(12) / FIXED, body.readInt32LE(16) / FIXED],
                    stops: readStops(body, 20)
                });
            case 35: // CreateRadialGradient
                return createSourcePicture(server, client, body.readUInt32LE(0), {
                    kind: 'radial',
                    p1: [body.readInt32LE(4) / FIXED, body.readInt32LE(8) / FIXED],
                    p2: [body.readInt32LE(12) / FIXED, body.readInt32LE(16) / FIXED],
                    r1: body.readInt32LE(20) / FIXED,
                    r2: body.readInt32LE(24) / FIXED,
                    stops: readStops(body, 28)
                });
            case 36: // CreateConicalGradient
                return createSourcePicture(server, client, body.readUInt32LE(0), {
                    kind: 'conical',
                    p1: [body.readInt32LE(4) / FIXED, body.readInt32LE(8) / FIXED],
                    angle: body.readInt32LE(12) / FIXED,
                    stops: readStops(body, 16)
                });
            default:
                // AddGlyphsFromPicture(21) is unimplemented everywhere;
                // 3/9/14-16 are unused in renderproto
                throw new XError(codes.Implementation, 0, minor);
        }
    }
};
