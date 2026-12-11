const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { boot } = require('./boot');

const W = 16, H = 16;
const WHITE = 0xffffff;
const BLACK = 0;

describe('xserver: RENDER', () => {

    let server, display, X, root, render;

    beforeEach((t, done) => {
        boot((err, ctx) => {
            if (err) return done(err);
            ({ server, display, X } = ctx);
            root = display.screen[0].root;
            X.require('render', (err2, ext) => {
                if (err2) return done(err2);
                render = ext;
                done();
            });
        });
    });

    afterEach(() => {
        X.terminate();
        server = display = X = render = null;
    });

    // depth-24 pixmap wrapped in an rgb24 picture, filled solid black
    function mkCanvas() {
        const pixmap = X.AllocID();
        X.CreatePixmap(pixmap, root, 24, W, H);
        const pic = X.AllocID();
        render.CreatePicture(pic, pixmap, render.rgb24);
        render.FillRectangles(render.PictOp.Src, pic, [0, 0, 0, 1], [0, 0, W, H]);
        return { pixmap, pic };
    }

    // a8 pixmap wrapped in a picture, cleared to alpha 0
    function mkMask() {
        const pixmap = X.AllocID();
        X.CreatePixmap(pixmap, root, 8, W, H);
        const pic = X.AllocID();
        render.CreatePicture(pic, pixmap, render.a8);
        render.FillRectangles(render.PictOp.Src, pic, [0, 0, 0, 0], [0, 0, W, H]);
        return { pixmap, pic };
    }

    function readBack(drawable, cb) {
        X.GetImage(2, drawable, 0, 0, W, H, 0xffffffff, (err, img) => {
            if (err) throw err;
            cb(img.data);
        });
    }

    function px(data, x, y) {
        return data.readUInt32LE((y * W + x) * 4) & 0xffffff;
    }

    const red = v => (v >> 16) & 0xff;
    const green = v => (v >> 8) & 0xff;
    const blue = v => v & 0xff;

    function approx(actual, expected, tol, msg) {
        assert.ok(Math.abs(actual - expected) <= tol,
            `${msg || 'value'}: ${actual} not within ${tol} of ${expected}`);
    }

    describe('handshake', () => {

        it('QueryVersion reports 0.11', (t, done) => {
            render.QueryVersion(0, 11, (err, ver) => {
                if (err) return done(err);
                assert.deepStrictEqual(ver, [0, 11]);
                done();
            });
        });

        it('require() derives the standard picture formats', () => {
            assert.ok(render.rgba32, 'rgba32');
            assert.ok(render.rgb24, 'rgb24');
            assert.ok(render.a8, 'a8');
            assert.ok(render.mono1, 'mono1');
        });

        it('QueryPictFormats decodes the screens section', (t, done) => {
            render.QueryPictFormats((err, res) => {
                if (err) return done(err);
                assert.strictEqual(res.screens.length, 1);
                const screen = res.screens[0];
                assert.strictEqual(screen.fallback, render.rgb24);
                assert.deepStrictEqual(screen.depths, [{
                    depth: 24,
                    visuals: [{
                        visual: display.screen[0].root_visual,
                        format: render.rgb24
                    }]
                }]);
                assert.deepStrictEqual(res.subpixels, [render.Subpixel.Unknown]);
                done();
            });
        });

        it('findVisualFormat answers for the root visual', () => {
            assert.strictEqual(
                render.findVisualFormat(display.screen[0].root_visual),
                render.rgb24);
            assert.strictEqual(render.findVisualFormat(0x12345), undefined);
        });

        it('QueryFilters lists nearest/bilinear/convolution', (t, done) => {
            render.QueryFilters((err, res) => {
                if (err) return done(err);
                const filters = res[1];
                for (const f of ['nearest', 'bilinear', 'convolution'])
                    assert.ok(filters.includes(f), f);
                done();
            });
        });

        it('QueryPictIndexValues answers with Match (no indexed formats)', (t, done) => {
            render.QueryPictIndexValues(render.rgb24, err => {
                assert.strictEqual(err.error, 8); // BadMatch
                done();
                return true;
            });
        });
    });

    describe('FillRectangles', () => {

        it('Src fills exactly the requested rect', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            render.FillRectangles(render.PictOp.Src, pic, [1, 0, 0, 1], [2, 3, 4, 5]);
            readBack(pixmap, data => {
                for (let y = 0; y < H; y++)
                    for (let x = 0; x < W; x++) {
                        const inside = x >= 2 && x < 6 && y >= 3 && y < 8;
                        assert.strictEqual(px(data, x, y), inside ? 0xff0000 : BLACK,
                            `pixel ${x},${y}`);
                    }
                done();
            });
        });

        it('Over blends premultiplied color with the destination', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            render.FillRectangles(render.PictOp.Src, pic, [1, 1, 1, 1], [0, 0, W, H]);
            // premultiplied half-transparent red over white
            render.FillRectangles(render.PictOp.Over, pic, [0.5, 0, 0, 0.5], [0, 0, W, H]);
            readBack(pixmap, data => {
                const v = px(data, 4, 4);
                approx(red(v), 255, 2, 'red');
                approx(green(v), 127, 2, 'green');
                approx(blue(v), 127, 2, 'blue');
                done();
            });
        });

        it('Clear zeroes the rect regardless of color', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            render.FillRectangles(render.PictOp.Src, pic, [1, 1, 1, 1], [0, 0, W, H]);
            render.FillRectangles(render.PictOp.Clear, pic, [1, 1, 1, 1], [0, 0, 4, 4]);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 1, 1), BLACK);
                assert.strictEqual(px(data, 5, 5), WHITE);
                done();
            });
        });
    });

    describe('Composite', () => {

        it('solid fill source composites into the destination region', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 0, 1, 0, 1);
            render.Composite(render.PictOp.Over, solid, 0, pic, 0, 0, 0, 0, 2, 2, 5, 5);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 3, 3), 0x00ff00);
                assert.strictEqual(px(data, 1, 1), BLACK);
                assert.strictEqual(px(data, 7, 7), BLACK);
                done();
            });
        });

        it('a8 mask gates the source', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const mask = mkMask();
            render.FillRectangles(render.PictOp.Src, mask.pic, [0, 0, 0, 1], [4, 4, 4, 4]);
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 0, 0, 1, 1);
            render.Composite(render.PictOp.Over, solid, mask.pic, pic, 0, 0, 0, 0, 0, 0, W, H);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 5, 5), 0x0000ff);
                assert.strictEqual(px(data, 2, 2), BLACK);
                assert.strictEqual(px(data, 9, 9), BLACK);
                done();
            });
        });

        it('depth-32 source keeps PutImage alpha (premultiplied Over)', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            render.FillRectangles(render.PictOp.Src, pic, [1, 1, 1, 1], [0, 0, W, H]);
            const src = X.AllocID();
            X.CreatePixmap(src, root, 32, 4, 4);
            const gc = X.AllocID();
            X.CreateGC(gc, src);
            // premultiplied half-transparent red: a=0x80, r=0x80
            const data = Buffer.alloc(4 * 4 * 4);
            for (let i = 0; i < 16; i++)
                data.writeUInt32LE(0x80800000, i * 4);
            X.PutImage(2, src, gc, 4, 4, 0, 0, 0, 32, data);
            const srcPic = X.AllocID();
            render.CreatePicture(srcPic, src, render.rgba32);
            render.Composite(render.PictOp.Over, srcPic, 0, pic, 0, 0, 0, 0, 0, 0, 4, 4);
            readBack(pixmap, out => {
                const v = px(out, 1, 1);
                approx(red(v), 255, 2, 'red');
                approx(green(v), 127, 2, 'green');
                approx(blue(v), 127, 2, 'blue');
                assert.strictEqual(px(out, 5, 5), WHITE);
                done();
            });
        });

        it('repeat Normal tiles the source', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const src = X.AllocID();
            X.CreatePixmap(src, root, 24, 2, 2);
            const gc = X.AllocID();
            X.CreateGC(gc, src, { foreground: WHITE });
            X.PolyFillRectangle(src, gc, [0, 0, 2, 2]);
            X.ChangeGC(gc, { foreground: BLACK });
            X.PolyPoint(0, src, gc, [1, 0, 0, 1]); // checker: white on the main diagonal
            const srcPic = X.AllocID();
            render.CreatePicture(srcPic, src, render.rgb24, { repeat: render.Repeat.Normal });
            render.Composite(render.PictOp.Src, srcPic, 0, pic, 0, 0, 0, 0, 0, 0, 8, 8);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 0, 0), WHITE);
                assert.strictEqual(px(data, 1, 0), BLACK);
                assert.strictEqual(px(data, 4, 4), WHITE);
                assert.strictEqual(px(data, 5, 4), BLACK);
                assert.strictEqual(px(data, 6, 6), WHITE);
                done();
            });
        });

        it('SetPictureTransform maps destination into source space', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const src = X.AllocID();
            X.CreatePixmap(src, root, 24, 8, 8);
            const gc = X.AllocID();
            X.CreateGC(gc, src, { foreground: BLACK });
            X.PolyFillRectangle(src, gc, [0, 0, 8, 8]);
            X.ChangeGC(gc, { foreground: WHITE });
            X.PolyPoint(0, src, gc, [7, 7]);
            const srcPic = X.AllocID();
            render.CreatePicture(srcPic, src, render.rgb24);
            render.SetPictureTransform(srcPic, [2, 0, 0, 0, 2, 0, 0, 0, 1]);
            render.Composite(render.PictOp.Src, srcPic, 0, pic, 0, 0, 0, 0, 0, 0, 4, 4);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 3, 3), WHITE); // (3.5, 3.5) -> src (7, 7)
                assert.strictEqual(px(data, 2, 2), BLACK);
                done();
            });
        });

        it('bilinear filter interpolates between texels', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const src = X.AllocID();
            X.CreatePixmap(src, root, 24, 2, 1);
            const gc = X.AllocID();
            X.CreateGC(gc, src, { foreground: BLACK });
            X.PolyFillRectangle(src, gc, [0, 0, 2, 1]);
            X.ChangeGC(gc, { foreground: WHITE });
            X.PolyPoint(0, src, gc, [1, 0]);
            const srcPic = X.AllocID();
            render.CreatePicture(srcPic, src, render.rgb24, { repeat: render.Repeat.Pad });
            render.SetPictureTransform(srcPic, [0.5, 0, 0, 0, 0.5, 0, 0, 0, 1]);
            render.SetPictureFilter(srcPic, 'bilinear');
            render.Composite(render.PictOp.Src, srcPic, 0, pic, 0, 0, 0, 0, 0, 0, 4, 1);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 0, 0), BLACK);
                assert.strictEqual(px(data, 3, 0), WHITE);
                const a = red(px(data, 1, 0));
                const b = red(px(data, 2, 0));
                assert.ok(a > 30 && a < 100, `quarter blend, got ${a}`);
                assert.ok(b > 155 && b < 225, `three-quarter blend, got ${b}`);
                done();
            });
        });
    });

    describe('gradients', () => {

        it('linear gradient ramps between the stops', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const grad = X.AllocID();
            render.LinearGradient(grad, [0, 0], [W, 0],
                [[0, [0, 0, 0, 1]], [1, [1, 1, 1, 1]]]);
            render.Composite(render.PictOp.Src, grad, 0, pic, 0, 0, 0, 0, 0, 0, W, H);
            readBack(pixmap, data => {
                assert.ok(red(px(data, 0, 8)) < 20, 'left edge dark');
                assert.ok(red(px(data, 15, 8)) > 235, 'right edge bright');
                const mid = red(px(data, 8, 8));
                assert.ok(mid > 100 && mid < 160, `midpoint gray, got ${mid}`);
                done();
            });
        });

        it('radial gradient is bright at the center, dark at the rim', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const grad = X.AllocID();
            render.RadialGradient(grad, [8, 8], [8, 8], 0, 8,
                [[0, [1, 1, 1, 1]], [1, [0, 0, 0, 1]]]);
            render.Composite(render.PictOp.Src, grad, 0, pic, 0, 0, 0, 0, 0, 0, W, H);
            readBack(pixmap, data => {
                assert.ok(red(px(data, 8, 8)) > 200, 'center bright');
                assert.ok(red(px(data, 0, 0)) < 30, 'corner dark');
                done();
            });
        });

        it('conical gradient varies with the angle around the center', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const grad = X.AllocID();
            render.ConicalGradient(grad, [8, 8], 0,
                [[0, [0, 0, 0, 1]], [1, [1, 1, 1, 1]]]);
            render.Composite(render.PictOp.Src, grad, 0, pic, 0, 0, 0, 0, 0, 0, W, H);
            readBack(pixmap, data => {
                assert.ok(red(px(data, 12, 8)) < 30, 'angle ~0 near the first stop');
                const left = red(px(data, 4, 8));
                assert.ok(left > 100 && left < 155, `angle ~pi mid-ramp, got ${left}`);
                done();
            });
        });

        // A stop's colour is straight, as X.org hands it to pixman: read as
        // premultiplied, half-alpha red came out at half its brightness on
        // every real server. Values checked against Xvfb (pixman).
        it('a gradient takes its stop colours straight', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const grad = X.AllocID();
            render.LinearGradient(grad, [0, 0], [W, 0],
                [[0, [1, 0, 0, 0.5]], [1, [1, 0, 0, 0.5]]]);
            render.Composite(render.PictOp.Over, grad, 0, pic, 0, 0, 0, 0, 0, 0, W, H);
            readBack(pixmap, data => {
                // half-alpha red over black
                const v = px(data, 8, 8);
                approx(red(v), 128, 2, 'red');
                approx(green(v), 0, 2, 'green');
                approx(blue(v), 0, 2, 'blue');
                done();
            });
        });

        it('a gradient interpolates its stops straight', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const grad = X.AllocID();
            render.LinearGradient(grad, [0, 0], [W, 0],
                [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 0]]]);
            render.Composite(render.PictOp.Src, grad, 0, pic, 0, 0, 0, 0, 0, 0, W, H);
            readBack(pixmap, data => {
                // half way: straight (0.5, 0, 0.5) at alpha 0.5, which is
                // what canvas does too, and why a stop of no alpha fades
                // through its own colour; Xvfb draws red 56, blue 64
                const v = px(data, 8, 8);
                approx(red(v), 60, 8, 'red');
                approx(blue(v), 60, 8, 'blue');
                done();
            });
        });
    });

    describe('geometry', () => {

        it('Triangles through an a8 mask fills with antialiased edges', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 1, 1, 1);
            render.Triangles(render.PictOp.Over, solid, 0, 0, pic, render.a8,
                [0, 0, 8, 0, 0, 8]);
            readBack(pixmap, data => {
                assert.ok(red(px(data, 1, 1)) > 200, 'inside');
                assert.strictEqual(px(data, 7, 7), BLACK);
                // the hypotenuse runs corner to corner through this pixel:
                // 128 of its 255 samples are inside, as Xvfb draws it
                assert.strictEqual(red(px(data, 3, 4)), 128);
                done();
            });
        });

        it('with no maskFormat, a picture draws Sharp edges, as X.Org does', (t, done) => {
            // renderproto says a picture's poly-edge defaults to Smooth; the
            // X.Org server has always made it Sharp, so a shape with no
            // maskFormat is aliased there unless the destination asks
            const { pixmap, pic } = mkCanvas();
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 1, 1, 1);
            render.Triangles(render.PictOp.Over, solid, 0, 0, pic, 0,
                [0, 0, 8, 0, 0, 8]);
            readBack(pixmap, data => {
                for (let y = 0; y < 9; y++)
                    for (let x = 0; x < 9; x++)
                        assert.strictEqual(px(data, x, y), x + y < 7 ? WHITE : BLACK, `pixel ${x},${y}`);
                done();
            });
        });

        it('with no maskFormat each shape composites by itself', (t, done) => {
            // half-white triangles that overlap: through one mask the
            // overlap is drawn once, with none and Smooth edges twice
            const { pixmap, pic } = mkCanvas();
            const smooth = mkCanvas();
            render.ChangePicture(smooth.pic, { polyEdge: render.PolyEdge.Smooth });
            const half = X.AllocID();
            render.CreateSolidFill(half, 0.5, 0.5, 0.5, 0.5);
            const tris = [0, 0, 12, 0, 0, 12, 4, 4, 15, 4, 4, 15];
            render.Triangles(render.PictOp.Over, half, 0, 0, pic, render.a8, tris);
            render.Triangles(render.PictOp.Over, half, 0, 0, smooth.pic, 0, tris);
            readBack(pixmap, once => {
                readBack(smooth.pixmap, twice => {
                    assert.strictEqual(red(px(once, 5, 5)), 127);
                    assert.strictEqual(red(px(twice, 5, 5)), 191);
                    assert.strictEqual(red(px(twice, 1, 1)), 127);
                    done();
                });
            });
        });

        it('an operator a clear source acts with reaches the whole destination', (t, done) => {
            // Src through the mask clears what the mask does not cover, all
            // of the picture, not just the triangle's box
            const { pixmap, pic } = mkCanvas();
            render.FillRectangles(render.PictOp.Src, pic, [1, 1, 1, 1], [0, 0, W, H]);
            const red1 = X.AllocID();
            render.CreateSolidFill(red1, 1, 0, 0, 1);
            render.Triangles(render.PictOp.Src, red1, 0, 0, pic, render.a8,
                [2, 2, 6, 2, 2, 6]);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 2, 2), 0xff0000);
                assert.strictEqual(px(data, 12, 12), BLACK);
                done();
            });
        });

        it('Trapezoids with vertical edges fills the exact rect', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 1, 1, 1);
            // top 3, bottom 8, left line x=2, right line x=6
            render.Trapezoids(render.PictOp.Over, solid, 0, 0, pic, 0,
                [3, 8, 2, 3, 2, 8, 6, 3, 6, 8]);
            readBack(pixmap, data => {
                for (let y = 0; y < H; y++)
                    for (let x = 0; x < W; x++) {
                        const inside = x >= 2 && x < 6 && y >= 3 && y < 8;
                        assert.strictEqual(px(data, x, y), inside ? WHITE : BLACK,
                            `pixel ${x},${y}`);
                    }
                done();
            });
        });

        it('TriStrip covers the quad', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 1, 1, 1);
            render.TriStrip(render.PictOp.Over, solid, 0, 0, pic, 0,
                [2, 2, 6, 2, 2, 6, 6, 6]);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 3, 3), WHITE);
                assert.strictEqual(px(data, 4, 4), WHITE);
                assert.strictEqual(px(data, 0, 0), BLACK);
                assert.strictEqual(px(data, 7, 7), BLACK);
                done();
            });
        });

        it('TriFan covers the quad', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 1, 1, 1);
            render.TriFan(render.PictOp.Over, solid, 0, 0, pic, 0,
                [2, 2, 6, 2, 6, 6, 2, 6]);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 3, 3), WHITE);
                assert.strictEqual(px(data, 4, 4), WHITE);
                assert.strictEqual(px(data, 0, 0), BLACK);
                assert.strictEqual(px(data, 7, 7), BLACK);
                done();
            });
        });

        it('AddTraps accumulates coverage into an a8 picture', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const mask = mkMask();
            // spanfix rect [1..5) x [2..6): top l/r/y, bottom l/r/y
            render.AddTraps(mask.pic, 0, 0, [1, 5, 2, 1, 5, 6]);
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 0, 0, 1);
            render.Composite(render.PictOp.Over, solid, mask.pic, pic, 0, 0, 0, 0, 0, 0, W, H);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 2, 3), 0xff0000);
                assert.strictEqual(px(data, 0, 0), BLACK);
                assert.strictEqual(px(data, 6, 3), BLACK);
                done();
            });
        });

        it('AddTraps ignores the clip, and pictures that are not alpha-only', (t, done) => {
            // as fb hands the picture to pixman_add_traps, which rasterizes
            // only into a1/a4/a8 images and sees no clip
            const { pixmap, pic } = mkCanvas();
            const mask = mkMask();
            render.SetPictureClipRectangles(mask.pic, 0, 0, [0, 0, 1, 1]);
            render.AddTraps(mask.pic, 0, 0, [1, 5, 2, 1, 5, 6]);
            render.AddTraps(pic, 0, 0, [1, 5, 2, 1, 5, 6]);
            readBack(pixmap, before => {
                assert.ok([...before].every(v => v === 0), 'depth 24 untouched');
                render.SetPictureClipRectangles(mask.pic, 0, 0, [0, 0, W, H]);
                const solid = X.AllocID();
                render.CreateSolidFill(solid, 1, 0, 0, 1);
                render.Composite(render.PictOp.Over, solid, mask.pic, pic, 0, 0, 0, 0, 0, 0, W, H);
                readBack(pixmap, data => {
                    assert.strictEqual(px(data, 2, 3), 0xff0000);
                    done();
                });
            });
        });

        it('the client sends FIXED truncated toward zero, a tiny value as 0', () => {
            // floatToFix was parseInt(f * 65536), which reads a tiny
            // product in exponent notation: 4e-11 went out as 4 units
            const pixmap = X.AllocID();
            X.CreatePixmap(pixmap, root, 8, W, H);
            const pic = X.AllocID();
            render.CreatePicture(pic, pixmap, render.a8);
            const sent = [];
            const put = X.pack_stream.put;
            X.pack_stream.put = function (buf) {
                sent.push(Buffer.from(buf));
                return put.apply(this, arguments);
            };
            try {
                render.AddTraps(pic, 0, 0, [4e-11 / 65536, -4e-11 / 65536, 1.3, -1.3, 0.99999999999, -2.5]);
            } finally {
                X.pack_stream.put = put;
            }
            const req = sent[sent.length - 1];
            assert.deepStrictEqual([0, 1, 2, 3, 4, 5].map(i => req.readInt32LE(12 + i * 4)),
                [0, 0, 85196, -85196, 65535, -163840]);
        });

        it('rejects an unknown maskFormat', (t, done) => {
            const { pic } = mkCanvas();
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 1, 1, 1);
            X.once('error', err => {
                assert.strictEqual(err.error, render.firstError + 0); // BadPictFormat
                done();
            });
            render.Triangles(render.PictOp.Over, solid, 0, 0, pic, 0x7777, [0, 0, 8, 0, 0, 8]);
        });
    });

    describe('glyphs', () => {

        function addGlyph(gsid, id, value, offX) {
            render.AddGlyphs(gsid, [{
                id,
                width: 4,
                height: 4,
                x: 0,
                y: 4,
                offX: (offX || 0) * 64,
                offY: 0,
                image: Buffer.alloc(16, value)
            }]);
        }

        it('CompositeGlyphs8 draws added glyphs at the pen position', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const gs = X.AllocID();
            render.CreateGlyphSet(gs, render.a8);
            addGlyph(gs, 65, 255);
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 1, 1, 1);
            render.CompositeGlyphs8(render.PictOp.Over, solid, pic, 0, gs, 0, 0,
                [[2, 8, 'A']]);
            readBack(pixmap, data => {
                // image origin: pen (2,8) - (x=0, y=4) -> cols 2..6, rows 4..8
                assert.strictEqual(px(data, 3, 5), WHITE);
                assert.strictEqual(px(data, 1, 5), BLACK);
                assert.strictEqual(px(data, 3, 3), BLACK);
                assert.strictEqual(px(data, 3, 8), BLACK);
                done();
            });
        });

        it('glyphset-switch elements and glyph advances apply', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const gs1 = X.AllocID();
            const gs2 = X.AllocID();
            render.CreateGlyphSet(gs1, render.a8);
            render.CreateGlyphSet(gs2, render.a8);
            addGlyph(gs1, 65, 255, 4);
            addGlyph(gs2, 66, 128, 4);
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 1, 1, 1);
            render.CompositeGlyphs8(render.PictOp.Over, solid, pic, 0, gs1, 0, 0,
                [[2, 8, 'A'], gs2, [0, 0, 'B']]);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 3, 5), WHITE);        // 'A' at pen (2,8)
                const v = red(px(data, 7, 5));                    // 'B' at pen (6,8), alpha 128
                approx(v, 128, 4, 'half-coverage glyph');
                done();
            });
        });

        it('CompositeGlyphs32 accepts wide ids', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const gs = X.AllocID();
            render.CreateGlyphSet(gs, render.a8);
            addGlyph(gs, 0xbeef, 255);
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 1, 1, 1);
            render.CompositeGlyphs32(render.PictOp.Over, solid, pic, 0, gs, 0, 0,
                [[2, 8, String.fromCharCode(0xbeef)]]);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 3, 5), WHITE);
                done();
            });
        });

        it('ReferenceGlyphSet shares glyphs with the original set', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            const gs = X.AllocID();
            render.CreateGlyphSet(gs, render.a8);
            addGlyph(gs, 65, 255);
            const ref = X.AllocID();
            render.ReferenceGlyphSet(ref, gs);
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 1, 1, 1);
            render.CompositeGlyphs8(render.PictOp.Over, solid, pic, 0, ref, 0, 0,
                [[2, 8, 'A']]);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 3, 5), WHITE);
                done();
            });
        });

        it('FreeGlyphs makes the glyph undefined (Glyph error)', (t, done) => {
            const { pic } = mkCanvas();
            const gs = X.AllocID();
            render.CreateGlyphSet(gs, render.a8);
            addGlyph(gs, 65, 255);
            render.FreeGlyphs(gs, [65]);
            const solid = X.AllocID();
            render.CreateSolidFill(solid, 1, 1, 1, 1);
            render.CompositeGlyphs8(render.PictOp.Over, solid, pic, 0, gs, 0, 0, ['A']);
            X.once('error', err => {
                assert.strictEqual(err.error, render.firstError + 4); // BadGlyph
                done();
            });
        });
    });

    describe('clip rectangles', () => {

        it('SetPictureClipRectangles restricts rendering', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            render.SetPictureClipRectangles(pic, 0, 0, [1, 1, 4, 4]);
            render.FillRectangles(render.PictOp.Src, pic, [1, 1, 1, 1], [0, 0, W, H]);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 2, 2), WHITE);
                assert.strictEqual(px(data, 0, 0), BLACK);
                assert.strictEqual(px(data, 6, 6), BLACK);
                done();
            });
        });

        it('clip origin offsets the rectangles; clipMask None clears', (t, done) => {
            const { pixmap, pic } = mkCanvas();
            render.SetPictureClipRectangles(pic, 8, 8, [0, 0, 2, 2]);
            render.FillRectangles(render.PictOp.Src, pic, [1, 1, 1, 1], [0, 0, W, H]);
            render.ChangePicture(pic, { clipMask: 0 });
            render.FillRectangles(render.PictOp.Src, pic, [1, 0, 0, 1], [0, 0, 4, 4]);
            readBack(pixmap, data => {
                assert.strictEqual(px(data, 8, 8), WHITE);   // clipped fill landed here
                assert.strictEqual(px(data, 4, 4), BLACK);   // outside the clip
                assert.strictEqual(px(data, 1, 1), 0xff0000); // clip cleared
                done();
            });
        });
    });

    describe('cursors', () => {

        it('CreateCursor and CreateAnimCursor from an rgba32 picture', (t, done) => {
            const src = X.AllocID();
            X.CreatePixmap(src, root, 32, 8, 8);
            const srcPic = X.AllocID();
            render.CreatePicture(srcPic, src, render.rgba32);
            render.FillRectangles(render.PictOp.Src, srcPic, [0, 0, 1, 1], [0, 0, 8, 8]);
            const cur = X.AllocID();
            render.CreateCursor(cur, srcPic, 1, 1);
            const anim = X.AllocID();
            render.CreateAnimCursor(anim, [[cur, 100]]);
            X.FreeCursor(anim);
            X.FreeCursor(cur);
            X.on('error', done);
            X.GetInputFocus(() => done());
        });
    });

    describe('core support for RENDER', () => {

        it('depth-8 pixmap PutImage/GetImage round-trip', (t, done) => {
            const pixmap = X.AllocID();
            X.CreatePixmap(pixmap, root, 8, W, 4);
            const gc = X.AllocID();
            X.CreateGC(gc, pixmap);
            const data = Buffer.alloc(W * 4);
            for (let i = 0; i < data.length; i++)
                data[i] = (i * 7) & 0xff;
            X.PutImage(2, pixmap, gc, W, 4, 0, 0, 0, 8, data);
            X.GetImage(2, pixmap, 0, 0, W, 4, 0xffffffff, (err, img) => {
                if (err) return done(err);
                assert.ok(img.data.subarray(0, data.length).equals(data));
                done();
            });
        });

        it('depth-32 pixmap PutImage/GetImage keeps the alpha byte', (t, done) => {
            const pixmap = X.AllocID();
            X.CreatePixmap(pixmap, root, 32, 4, 4);
            const gc = X.AllocID();
            X.CreateGC(gc, pixmap);
            const data = Buffer.alloc(4 * 4 * 4);
            for (let i = 0; i < 16; i++)
                data.writeUInt32LE((0xab000000 + i * 0x010203) >>> 0, i * 4);
            X.PutImage(2, pixmap, gc, 4, 4, 0, 0, 0, 32, data);
            X.GetImage(2, pixmap, 0, 0, 4, 4, 0xffffffff, (err, img) => {
                if (err) return done(err);
                assert.ok(img.data.equals(data));
                done();
            });
        });
    });

    describe('colour range', () => {

        // Components are floats 0..1, premultiplied. A 16-bit value like
        // 0xffff clamps, which used to be silent — every example in this repo
        // that wrote stops that way rendered fully opaque instead of
        // translucent, for years, with nothing to notice it by.
        it('clamps out-of-range components and warns once', (t, done) => {
            const warnings = [];
            const realWarn = console.warn;
            console.warn = msg => warnings.push(String(msg));

            const { pic, pixmap } = mkCanvas();
            // 0x8000 as "half" is the classic mistake: it saturates to full.
            render.FillRectangles(render.PictOp.Src, pic, [0x8000, 0, 0, 0xffff],
                [0, 0, W, H]);
            render.FillRectangles(render.PictOp.Src, pic, [0xffff, 0, 0, 0xffff],
                [0, 0, 1, 1]);

            readBack(pixmap, data => {
                console.warn = realWarn;
                // clamped to full red, not half
                assert.strictEqual(px(data, 5, 5), 0xff0000);
                // two offending requests, one warning: the flag lives on the
                // extension instance, and beforeEach gives each test a fresh
                // connection, so this is exact rather than order-dependent
                assert.strictEqual(warnings.length, 1,
                    `expected exactly one warning, got ${warnings.length}`);
                assert.match(warnings[0], /outside 0\.\.1/);
                assert.match(warnings[0], /premultiplied/);
                done();
            });
        });

        it('strictColors turns an out-of-range component into a throw', () => {
            const { pic } = mkCanvas();
            render.strictColors = true;
            try {
                assert.throws(
                    () => render.FillRectangles(render.PictOp.Src, pic,
                        [0xffff, 0, 0, 0xffff], [0, 0, W, H]),
                    /outside 0\.\.1/);
                // NaN is caught by the same guard rather than writing garbage
                assert.throws(
                    () => render.FillRectangles(render.PictOp.Src, pic,
                        [NaN, 0, 0, 1], [0, 0, W, H]),
                    /outside 0\.\.1/);
                // and valid values still go through untouched
                assert.doesNotThrow(
                    () => render.FillRectangles(render.PictOp.Src, pic,
                        [0.5, 0.25, 0.5, 0.5], [0, 0, W, H]));
            } finally {
                render.strictColors = false;
            }
        });

        it('CreateSolidFill and gradient stops use the same guard', () => {
            render.strictColors = true;
            try {
                assert.throws(() => render.CreateSolidFill(X.AllocID(), 0xffff, 0, 0, 0xffff),
                    /outside 0\.\.1/);
                assert.throws(() => render.CreateLinearGradient(X.AllocID(), [0, 0], [W, 0],
                    [[0, [0xffff, 0, 0, 0xffff]], [1, [0, 0, 0xffff, 0xffff]]]),
                    /outside 0\.\.1/);
            } finally {
                render.strictColors = false;
            }
        });
    });

    describe('blend operators', () => {

        // [source, backdrop], premultiplied 0xAARRGGBB: opaque over opaque,
        // translucent over opaque, opaque over translucent, both translucent
        const PAIRS = [
            [0xff3366cc, 0xffcc6633],
            [0x80402010, 0xff80c0f0],
            [0xffe0a060, 0x80203040],
            [0x60301808, 0xa0506070]
        ];
        // What Xvfb (pixman 0.46.4) drew for each pair, composited onto an
        // rgba32 picture. pixman runs ColorDodge, ColorBurn, SoftLight and the
        // HSL modes in single-precision floats, where one in a few thousand
        // pixels can come out one away from this server's doubles
        // (test/render-blend.js); none of these does.
        const GOLDEN = {
            Multiply: [0xff292929, 0xff607887, 0xff8c6e48, 0xc4534e4d],
            Screen: [0xffd6a3d6, 0xffa0c8f1, 0xffe4b288, 0xc4716f74],
            Overlay: [0xffad5252, 0xff80b0ea, 0xffa88c60, 0xc4625d64],
            Darken: [0xff336633, 0xff808088, 0xff908060, 0xc462544e],
            Lighten: [0xffcc66cc, 0xff80c0f0, 0xffe0a070, 0xc4626973],
            ColorDodge: [0xffffaaff, 0xffc0e0f8, 0xfff0d097, 0xc4807577],
            ColorBurn: [0xff000000, 0xff4061bc, 0xff82502f, 0xc4444549],
            HardLight: [0xff5252ad, 0xff809096, 0xffd89460, 0xc4625750],
            SoftLight: [0xffb45a59, 0xff80b4eb, 0xffa88768, 0xc4626268],
            Difference: [0xff990099, 0xff40a0e0, 0xffc07040, 0xc4445a6e],
            Exclusion: [0xffad7aad, 0xff80b0e2, 0xffc89470, 0xc4626671],
            HSLHue: [0xff5083e9, 0xffb6b0b5, 0xffaa7a4a, 0xc46c6665],
            HSLSaturation: [0xffcc6633, 0xff84bfec, 0xff838383, 0xc45c6a7b],
            HSLColor: [0xff5083e9, 0xffb1b1b9, 0xffb77736, 0xc472645e],
            HSLLuminosity: [0xffaf4916, 0xff4e8fbf, 0xffb9a999, 0xc4515862]
        };

        // a picture of `depth` (32 or 24), one row of `pixels`
        function row(pixels, depth = 32) {
            const pixmap = X.AllocID();
            X.CreatePixmap(pixmap, root, depth, pixels.length, 1);
            const gc = X.AllocID();
            X.CreateGC(gc, pixmap);
            const bytes = Buffer.alloc(pixels.length * 4);
            pixels.forEach((p, i) => bytes.writeUInt32LE(p >>> 0, i * 4));
            X.PutImage(2, pixmap, gc, pixels.length, 1, 0, 0, 0, depth, bytes);
            X.FreeGC(gc);
            const pic = X.AllocID();
            render.CreatePicture(pic, pixmap, depth === 32 ? render.rgba32 : render.rgb24);
            return { pixmap, pic, n: pixels.length };
        }

        function readRow({ pixmap, n }, cb) {
            X.GetImage(2, pixmap, 0, 0, n, 1, 0xffffffff, (err, img) => {
                if (err) throw err;
                const out = [];
                for (let i = 0; i < n; i++)
                    out.push(img.data.readUInt32LE(i * 4));
                cb(out);
            });
        }

        const hex = list => list.map(p => '0x' + (p >>> 0).toString(16).padStart(8, '0'));
        // the colour of a premultiplied 0xAARRGGBB as [r, g, b, a] in 0..1,
        // which is what a solid takes
        const colourOf = p => [(p >>> 16) & 0xff, (p >>> 8) & 0xff, p & 0xff, p >>> 24].map(v => v / 255);

        for (const [name, want] of Object.entries(GOLDEN)) {
            it(`${name} composites each pair as pixman does`, (t, done) => {
                const src = row(PAIRS.map(p => p[0]));
                const dst = row(PAIRS.map(p => p[1]));
                render.Composite(render.PictOp[name], src.pic, 0, dst.pic, 0, 0, 0, 0, 0, 0, 4, 1);
                readRow(dst, got => {
                    assert.deepStrictEqual(hex(got), hex(want));
                    done();
                });
            });
        }

        it('a transparent source leaves the backdrop as it was, whatever the mode', (t, done) => {
            const backdrop = PAIRS.map(p => p[1]);
            const dsts = Object.keys(GOLDEN).map(name => {
                const src = row([0, 0, 0, 0]);
                const dst = row(backdrop);
                render.Composite(render.PictOp[name], src.pic, 0, dst.pic, 0, 0, 0, 0, 0, 0, 4, 1);
                return dst;
            });
            let left = dsts.length;
            for (const dst of dsts) {
                readRow(dst, got => {
                    assert.deepStrictEqual(hex(got), hex(backdrop));
                    if (--left === 0)
                        done();
                });
            }
        });

        it('onto rgb24 the backdrop is opaque', (t, done) => {
            // pair 0 is opaque over opaque, so its colour is the same at depth 24
            const names = Object.keys(GOLDEN);
            let left = names.length;
            for (const name of names) {
                const src = row([PAIRS[0][0]]);
                const dst = row([PAIRS[0][1]], 24);
                render.Composite(render.PictOp[name], src.pic, 0, dst.pic, 0, 0, 0, 0, 0, 0, 1, 1);
                readRow(dst, got => {
                    assert.strictEqual((got[0] & 0xffffff).toString(16), (GOLDEN[name][0] & 0xffffff).toString(16), name);
                    if (--left === 0)
                        done();
                });
            }
        });

        it('FillRectangles, Triangles and glyphs blend as Composite does', (t, done) => {
            const gs = X.AllocID();
            render.CreateGlyphSet(gs, render.a8);
            render.AddGlyphs(gs, [{
                id: 65, width: 4, height: 1, x: 0, y: 1, offX: 0, offY: 0, image: Buffer.alloc(4, 255)
            }]);
            const names = Object.keys(GOLDEN);
            const pending = [];
            for (const name of names) {
                const op = render.PictOp[name];
                const [s, d] = PAIRS[1];
                const solid = X.AllocID();
                render.CreateSolidFill(solid, ...colourOf(s));
                const filled = row([d, d, d, d]);
                render.FillRectangles(op, filled.pic, colourOf(s), [0, 0, 4, 1]);
                const shaped = row([d, d, d, d]);
                // a triangle over all of the row, so every pixel is covered
                render.Triangles(op, solid, 0, 0, shaped.pic, render.a8, [-10, -10, 100, -10, -10, 100]);
                const typed = row([d, d, d, d]);
                render.CompositeGlyphs8(op, solid, typed.pic, 0, gs, 0, 0, [[0, 1, 'A']]);
                for (const dst of [filled, shaped, typed])
                    pending.push([name, dst]);
            }
            let left = pending.length;
            for (const [name, dst] of pending) {
                readRow(dst, got => {
                    const want = GOLDEN[name][1];
                    assert.deepStrictEqual(hex(got), hex([want, want, want, want]), name);
                    if (--left === 0)
                        done();
                });
            }
        });

        it('a Disjoint operator, and one past HSLLuminosity, raise BadPictOp', (t, done) => {
            const src = row([PAIRS[0][0]]);
            const dst = row([PAIRS[0][1]]);
            render.Composite(render.PictOp.DisjointOver, src.pic, 0, dst.pic, 0, 0, 0, 0, 0, 0, 1, 1);
            X.once('error', err => {
                assert.strictEqual(err.error, render.firstError + 2); // BadPictOp
                assert.strictEqual(err.badParam, render.PictOp.DisjointOver);
                render.Composite(render.PictOp.BlendMaximum + 1, src.pic, 0, dst.pic, 0, 0, 0, 0, 0, 0, 1, 1);
                X.once('error', err2 => {
                    assert.strictEqual(err2.error, render.firstError + 2);
                    assert.strictEqual(err2.badParam, render.PictOp.BlendMaximum + 1);
                    done();
                });
            });
        });
    });

    describe('errors', () => {

        it('bad picture ids raise the Picture error', (t, done) => {
            render.FreePicture(0xbadf00d);
            X.once('error', err => {
                assert.strictEqual(err.error, render.firstError + 1); // BadPicture
                assert.strictEqual(err.badParam, 0xbadf00d);
                done();
            });
        });

        it('CreatePicture with mismatched depth raises Match', (t, done) => {
            const pixmap = X.AllocID();
            X.CreatePixmap(pixmap, root, 24, 4, 4);
            const pic = X.AllocID();
            render.CreatePicture(pic, pixmap, render.a8);
            X.once('error', err => {
                assert.strictEqual(err.error, 8); // BadMatch
                done();
            });
        });

        it('bad glyphset ids raise the GlyphSet error', (t, done) => {
            render.FreeGlyphSet(0xbadbad);
            X.once('error', err => {
                assert.strictEqual(err.error, render.firstError + 3); // BadGlyphSet
                done();
            });
        });

        it('AddGlyphsFromPicture is unimplemented', (t, done) => {
            const gs = X.AllocID();
            render.CreateGlyphSet(gs, render.a8);
            render.AddGlyphsFromPicture(gs, 0, []);
            X.once('error', err => {
                assert.strictEqual(err.error, 17); // BadImplementation
                done();
            });
        });
    });
});
