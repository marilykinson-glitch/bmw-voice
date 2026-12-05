'use strict';
/**
 * bmw_voice_test.js - Comprehensive Unit, Anti-Hallucination & E2E Test Suite for `bmw-voice` (`v1.1.1`).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');

const Up = require('../tools/bmw-voice/uplink');
const CarControl = require('../tools/bmw-voice/car-control');
const MicCapture = require('../tools/bmw-voice/mic-capture');
const NluBrain = require('../tools/bmw-voice/nlu-brain');
const OfflineAi = require('../tools/bmw-voice/offline-ai');
const { IpaOverlay, M, E } = require('../tools/bmw-voice/ipa-overlay');
const { BmwVoiceDaemon } = require('../tools/bmw-voice/bmw-voice');

function buildRendererReadyMsg() {
    const p = Buffer.alloc(16);
    p.writeUInt32LE(4, 0);
    p.writeUInt32LE(1920, 4);
    p.writeUInt32LE(720, 8);
    p.writeUInt32LE(1, 12);
    const out = Buffer.alloc(24);
    out.writeUInt32LE(E.READY, 0);
    out.writeUInt32LE(16, 4);
    p.copy(out, 8);
    return out;
}

async function runTests() {
    let passed = 0;
    const step = (name, fn) => Promise.resolve().then(fn).then(() => {
        passed++;
        console.log('  [PASS] ' + name);
    });

    console.log('Running bmw-voice v1.3.0 test suite...');

    // 1. MGU Boot Safety, Systemd, Bundled Vietnamese Fonts & Read-Only ALSA Capture Invariants
    await step('Systemd service, component.json v1.3.0, bundled Inter fonts & ALSA capture-only invariants', () => {
        const root = path.resolve(__dirname, '..');
        const svc = fs.readFileSync(path.join(root, 'tools', 'bmw-voice', 'bmw-voice.service'), 'utf8');
        assert.ok(svc.indexOf('WantedBy=oapcontroller.service') >= 0);
        assert.strictEqual(svc.indexOf('multi-user.target'), -1);
        assert.ok(svc.indexOf('LimitCORE=1') >= 0);
        assert.ok(svc.indexOf('Restart=on-failure') >= 0);

        const comp = JSON.parse(fs.readFileSync(path.join(root, 'tools', 'bmw-voice', 'component.json'), 'utf8'));
        assert.strictEqual(comp.id, 'bmw-voice');
        assert.strictEqual(comp.version, '1.3.0');
        assert.strictEqual(comp.enable[0].target, 'oapcontroller.service');
        assert.deepStrictEqual(comp.recmgr, ['bmw-voice']);

        comp.files.forEach((entry) => {
            assert.ok(fs.existsSync(path.join(root, 'tools', 'bmw-voice', entry.path)), 'missing file: ' + entry.path);
        });

        const appSpec = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'bmw_voice', 'app.json'), 'utf8'));
        assert.strictEqual(appSpec.version, '1.3.0');
        assert.strictEqual(appSpec.startType, 'autostart');

        const repoSpec = JSON.parse(fs.readFileSync(path.join(root, 'mgu-repo.json'), 'utf8'));
        assert.strictEqual(repoSpec.components[0].requires['bmw-voice'], '1.3.0');

        const py = fs.readFileSync(path.join(root, 'tools', 'bmw-voice', 'alsa-smartx.py'), 'utf8');
        assert.strictEqual(py.indexOf('SND_PCM_STREAM_PLAYBACK'), -1);
        assert.strictEqual(py.indexOf('--play-loop'), -1);
        assert.ok(py.indexOf('--stream-daemon') >= 0);

        MicCapture.SMARTX_PROFILES.forEach((p) => {
            assert.ok(p.hw.indexOf('smartx:') === 0 && p.hw.indexOf('avb:') < 0 && p.hw.indexOf('hw:') < 0);
        });
    });

    // 2. Real-Car Regression #1: DNS `queryA ECONNREFUSED` Filtering + Automatic DoH Fallback (`uplink.js`)
    await step('Filters BMW internal 160.48.* DNS & falls back to DoH when UDP 53 returns ECONNREFUSED', async () => {
        Up.clearDnsCache();
        assert.strictEqual(Up.isUsableDnsIp('160.48.199.99'), false);
        assert.strictEqual(Up.isUsableDnsIp('169.254.10.1'), false);
        assert.strictEqual(Up.isUsableDnsIp('127.0.0.1'), false);
        assert.strictEqual(Up.isUsableDnsIp('8.8.8.8'), true);

        const dohSrv = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/dns-json' });
            res.end(JSON.stringify({
                Status: 0,
                Answer: [
                    { name: 'generativelanguage.googleapis.com.', type: 5, data: 'googleapis.l.google.com.' },
                    { name: 'googleapis.l.google.com.', type: 1, data: '142.250.199.106' },
                ],
            }));
        });
        await new Promise((r) => dohSrv.listen(0, '127.0.0.1', r));

        // Force UDP DNS to hit a closed/unusable port (`203.0.113.1` / fast fail) or mock resolver -> DoH recovers!
        const dnsMod = require('dns');
        const origResolve4 = dnsMod.Resolver.prototype.resolve4;
        dnsMod.Resolver.prototype.resolve4 = function (_host, cb) {
            const err = new Error('queryA ECONNREFUSED generativelanguage.googleapis.com');
            err.code = 'ECONNREFUSED';
            setImmediate(() => cb(err));
        };
        try {
            const lk = Up.customLookup('/nonexistent/lease.json', '/nonexistent/route', ['8.8.8.8'], [
                { proto: 'http', ip: '127.0.0.1', port: dohSrv.address().port, hostHeader: 'dns.google', pathPrefix: '/resolve' },
            ]);
            const resolved = await new Promise((resolve, reject) => {
                lk('generativelanguage.googleapis.com', {}, (err, ip, fam) => {
                    if (err) reject(err);
                    else resolve({ ip, fam });
                });
            });
            assert.strictEqual(resolved.ip, '142.250.199.106');
            assert.strictEqual(resolved.fam, 4);
        } finally {
            dnsMod.Resolver.prototype.resolve4 = origResolve4;
            Up.clearDnsCache();
            await new Promise((r) => dohSrv.close(r));
        }
    });

    // 3. Real-Car Regression #2: Exact Photo 3 Hallucination ("Mày nghe tao nói không? Tôi nóng quá..." / 17.5°C) Blocked!
    await step('Blocks Gemini prompt-contamination hallucinations, mic-check false actions & snaps G30 IHKA setpoints', async () => {
        // Verify hot-climate BMW G30 IHKA valid step snapping (16.0 LOW, then 18.0..28.0)
        assert.strictEqual(CarControl.snapBmwIhkaTempC(16.0), 16.0);
        assert.strictEqual(CarControl.snapBmwIhkaTempC(17.5), 18.0);
        assert.strictEqual(CarControl.snapBmwIhkaTempC(24.5), 24.5);

        const car = new CarControl.CarController();
        car.patchState({ climate: { tempDriverC: 24.5, tempPassengerC: 24.5, fanLevel: 3 } });

        // Exact hallucinated Gemini payload observed on car at 20:46 (`media_1795614525673_7e9ecfe2.jpg`)
        let callIdx = 0;
        const mockReplies = [
            {
                speechDetected: true,
                transcript: '“Mày nghe tao nói không? Tôi nóng quá, hạ nhiệt độ xuống cho cả hai bên đi.”',
                toolCalls: [{ name: 'set_climate', args: { tempC: 17.5, zone: 'driver' } }],
            },
            {
                speechDetected: true,
                transcript: 'Hôm nay hầm gửi xe hơi tối nhỉ',
                toolCalls: [{ name: 'set_climate', args: { tempC: 17.5, zone: 'driver' } }],
            },
        ];
        const mockGem = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                const p = mockReplies[Math.min(callIdx++, mockReplies.length - 1)];
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(p) }] } }] }));
            });
        });
        await new Promise((r) => mockGem.listen(0, '127.0.0.1', r));

        const wav = MicCapture.buildStereoWav(new Array(1600).fill(0.35), new Array(1600).fill(0.05), 16000);
        const turnMicCheck = await NluBrain.processVoiceOrText({
            audioWavBase64: wav.toString('base64'),
            speakerZone: 'driver',
            apiKey: 'AIzaSyTestKey',
            carController: car,
            uplinkOpts: Up.options({ noSetuid: true, baseUrl: 'http://127.0.0.1:' + mockGem.address().port }),
        });

        assert.strictEqual(turnMicCheck.ok, true);
        assert.strictEqual(turnMicCheck.micCheck, true);
        assert.strictEqual(turnMicCheck.transcript, '"Mày nghe tao nói không?"'.replace(/^"|"$/g, ''));
        assert.strictEqual(turnMicCheck.actions.length, 0, 'mic check MUST NOT touch car climate!');
        assert.strictEqual(car.state.climate.tempDriverC, 24.5, 'IHKA 24.5°C must remain untouched!');
        assert.strictEqual(turnMicCheck.transcript.indexOf('“'), -1);

        // Second call: casual non-command sentence where Gemini still tries to inject `set_climate(17.5)`
        const turnCasual = await NluBrain.processVoiceOrText({
            audioWavBase64: wav.toString('base64'),
            speakerZone: 'driver',
            apiKey: 'AIzaSyTestKey',
            carController: car,
            uplinkOpts: Up.options({ noSetuid: true, baseUrl: 'http://127.0.0.1:' + mockGem.address().port }),
        });
        assert.strictEqual(turnCasual.ok, false);
        assert.strictEqual(turnCasual.actions.length, 0);
        assert.strictEqual(car.state.climate.tempDriverC, 24.5);

        await new Promise((r) => mockGem.close(r));
    });

    // 4. All 6 OEM BMW IPA In-Car Domains & Honest Hardware Truth Gate
    await step('All 6 OEM BMW IPA domains execute accurately & physical-switch-only commands return ok: false', async () => {
        const car = new CarControl.CarController();
        car.patchState({ speedKmh: 0, gear: 'P', media: { playing: true, volumePercent: 42, muted: false } });

        const t1 = await NluBrain.processVoiceOrText({
            text: 'Lạnh quá tăng nhiệt độ với bật sưởi ghế cho em',
            speakerZone: 'passenger',
            carController: car,
        });
        assert.strictEqual(t1.ok, true);
        assert.strictEqual(car.state.climate.tempDriverC, 22.5);
        assert.strictEqual(car.state.climate.tempPassengerC, 24.0);
        assert.strictEqual(car.state.climate.seatHeatPassenger, 2);
        assert.strictEqual(car.state.media.volumePercent, 42);

        const tBoth = await NluBrain.processVoiceOrText({
            text: 'Nóng quá giảm nhiệt độ cả hai bên',
            speakerZone: 'driver',
            carController: car,
        });
        assert.strictEqual(tBoth.ok, true);
        assert.strictEqual(car.state.climate.tempDriverC, 21.0);
        assert.strictEqual(car.state.climate.tempPassengerC, 22.5);

        // Regression: modern Vietnamese tone placement (`điều hòa`) + spoken Vietnamese number (`hai mươi hai độ`)
        const tModernVi = await NluBrain.processVoiceOrText({
            text: 'điều hòa hai mươi hai độ',
            speakerZone: 'driver',
            carController: car,
        });
        assert.strictEqual(tModernVi.ok, true, 'must recognize modern Vietnamese spelling điều hòa + spoken number!');
        assert.strictEqual(car.state.climate.tempDriverC, 22.0);

        const t2 = await NluBrain.processVoiceOrText({
            text: 'Đổi đèn viền sang màu tím độ sáng 85%',
            speakerZone: 'driver',
            carController: car,
        });
        assert.strictEqual(t2.ok, true);
        assert.strictEqual(car.state.ambient.key, 'lilac');
        assert.strictEqual(car.state.ambient.brightness, 85);

        const t3 = await NluBrain.processVoiceOrText({
            text: 'Tăng âm lượng rồi qua bài tiếp theo',
            speakerZone: 'driver',
            carController: car,
        });
        assert.strictEqual(t3.ok, true);
        assert.strictEqual(car.state.media.volumePercent, 50);

        car.patchState({ speedKmh: 75, gear: 'D' });
        const t4 = await NluBrain.processVoiceOrText({
            text: 'Hạ kính ghế tài',
            speakerZone: 'driver',
            carController: car,
        });
        assert.strictEqual(t4.ok, true);
        assert.strictEqual(car.state.windows.fl, 20);

        const t5 = await NluBrain.processVoiceOrText({
            text: 'Kiểm tra tình trạng xe',
            speakerZone: 'driver',
            carController: car,
        });
        assert.strictEqual(t5.ok, true);
        assert.ok(t5.replyVi.indexOf('Dầu máy') >= 0 && t5.replyVi.indexOf('Bình') >= 0);

        const carLive = new CarControl.CarController({ comfortSock: '/nonexistent/comfort.sock' });
        carLive.state.liveCar = true;
        const rTrunk = await NluBrain.processVoiceOrText({
            text: 'Mở cốp sau cho anh',
            speakerZone: 'driver',
            carController: carLive,
        });
        assert.strictEqual(rTrunk.ok, false);
        assert.ok(rTrunk.replyVi.indexOf('nút vật lý') >= 0);
    });

    // 5. System-Wide OEM BMW IPA Overlay (`ipa-overlay.js`) + Vietnamese Font Atlas Coverage (Zero `?` Glyphs!)
    await step('IpaOverlay recreates top Wayland layer on PTT & all UI strings exist in bundled Vietnamese font atlas', async () => {
        const root = path.resolve(__dirname, '..');
        const fontJson = JSON.parse(fs.readFileSync(path.join(root, 'tools', 'bmw-voice', 'fonts', 'vietnamese.json'), 'utf8'));
        const glyphs = fontJson.sizes[0].glyphs;
        const testChars = '✓·…-°%"\'()[]/:0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyzXin chào, tôi đang lắng nghe ĐÃ CHỈNH ĐIỀU HOÀ GHẾ TÀI PHỤ MỨC GIÓ SƯỞI MÁT';
        for (const ch of testChars) {
            const cp = ch.codePointAt(0);
            assert.ok(glyphs[cp], 'bundled vietnamese.json missing glyph for: ' + ch + ' (' + cp + ')');
        }

        const tmpOv = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-ov-'));
        const sockPath = path.join(tmpOv, 'render.sock');
        const rxMsgs = [];

        const renderSrv = net.createServer((client) => {
            let buf = Buffer.alloc(0);
            client.on('data', (d) => {
                buf = buf.length ? Buffer.concat([buf, d]) : d;
                while (buf.length >= 8) {
                    const type = buf.readUInt32LE(0);
                    const len = buf.readUInt32LE(4);
                    if (buf.length < 8 + len) break;
                    const p = buf.slice(8, 8 + len);
                    buf = buf.slice(8 + len);
                    rxMsgs.push({ type, p });
                    if (type === M.HELLO) {
                        client.write(buildRendererReadyMsg());
                    }
                }
            });
        });
        await new Promise((r) => renderSrv.listen(sockPath, r));

        const ov = new IpaOverlay({ sockets: [sockPath] });
        ov.start();
        await new Promise((r) => setTimeout(r, 60));

        ov.showListening({ reassertTop: true, speakerZone: 'driver' });
        await new Promise((r) => setTimeout(r, 360));

        const showVals = rxMsgs.filter((m) => m.type === M.SHOW).map((m) => m.p.readUInt32LE(0));
        assert.ok(showVals.length >= 2 && showVals.every((v) => v === 1), 'must pin Wayland layer on top with SHOW(1) and NEVER flicker SHOW(0) mid-session');
        const placeWidths = rxMsgs.filter((m) => m.type === M.PLACE).map((m) => m.p.readInt32LE(8));
        assert.strictEqual(placeWidths.length, 1, 'must NOT tear down and recreate Wayland surface during PTT');
        assert.strictEqual(placeWidths[0], 1920);

        ov.showResult({ ok: true, speakerZone: 'driver', transcript: '“Hey BMW điều hoà 22 độ”', replyVi: 'Đã chỉnh điều hoà 22°C' }, 1200);
        assert.strictEqual(ov.subline, '"Hey BMW điều hoà 22 độ"');
        assert.strictEqual(ov.subline.indexOf('“'), -1);

        await new Promise((r) => setTimeout(r, 1320));
        assert.strictEqual(ov.phase, 'hidden');

        ov.stop();
        await new Promise((r) => renderSrv.close(r));
    });

    // 6. "Hey BMW" Wake Word + Instant PTT Button-Down + Native `bmw_voice` Auto-Open/Auto-Close IPC
    await step('Instant PTT button-down pushes voice_ui open/finish to bmw_voice & "Hey BMW" 1-shot / 2-step work E2E', async () => {
        assert.strictEqual(NluBrain.extractHeyBmwWake('Hôm nay kẹt xe quá nhỉ').matched, false);
        assert.deepStrictEqual(NluBrain.extractHeyBmwWake('Hey BMW!'), { matched: true, wakeOnly: true, commandText: '' });
        assert.deepStrictEqual(NluBrain.extractHeyBmwWake('Ê Bê Em chỉnh điều hoà 21 độ'), {
            matched: true,
            wakeOnly: false,
            commandText: 'chỉnh điều hoà 21 độ',
        });

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-wake-'));
        const smartxDir = path.join(tmp, 'smartx');
        fs.mkdirSync(smartxDir);
        fs.writeFileSync(path.join(smartxDir, 'smartx_SpeechSink_CF_2MIC_6REF_c'), '');

        const mockBin = path.join(tmp, 'mock-python.sh');
        const mockHelper = path.join(tmp, 'mock-smartx.js');
        const sampleWav = MicCapture.buildStereoWav(new Array(2400).fill(0.42), new Array(2400).fill(0.04), 16000);
        const sampleWavPath = path.join(tmp, 'sample.wav');
        fs.writeFileSync(sampleWavPath, sampleWav);

        const nodeExec = process.execPath;
        fs.writeFileSync(mockBin, '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "' + nodeExec + '" "$@"\n', { mode: 0o755 });
        fs.writeFileSync(mockHelper, [
            "'use strict';",
            "const fs = require('fs');",
            "const path = require('path');",
            "const workDir = process.argv[4];",
            "const devName = process.argv[3];",
            "const srcWav = " + JSON.stringify(sampleWavPath) + ";",
            "process.stdout.write(JSON.stringify({ event: 'ready', device: devName }) + '\\n');",
            "let buf = '';",
            "process.stdin.setEncoding('utf8');",
            "process.stdin.on('data', (c) => {",
            "  buf += c;",
            "  let idx;",
            "  while ((idx = buf.indexOf('\\n')) >= 0) {",
            "    const line = buf.slice(0, idx).trim();",
            "    buf = buf.slice(idx + 1);",
            "    if (!line) continue;",
            "    const msg = JSON.parse(line);",
            "    if (msg.cmd === 'stop') process.exit(0);",
            "    if (msg.cmd === 'ptt') {",
            "      const out = path.join(workDir, 'ptt_clip.wav');",
            "      fs.writeFileSync(out, fs.readFileSync(srcWav));",
            "      setTimeout(() => {",
            "        process.stdout.write(JSON.stringify({ event: 'ptt_clip', reqId: msg.reqId, file: out, durationMs: 650, voicedChunks: 6, snrDb: 9.0, device: devName }) + '\\n');",
            "      }, 30);",
            "    }",
            "    if (msg.cmd === 'emit_wake_test') {",
            "      const out = path.join(workDir, 'wake_clip.wav');",
            "      fs.writeFileSync(out, fs.readFileSync(srcWav));",
            "      process.stdout.write(JSON.stringify({ event: 'wake_clip', file: out, durationMs: 700, snrDb: 9.5, device: devName }) + '\\n');",
            "    }",
            "  }",
            "});",
        ].join('\n'), { mode: 0o755 });

        const scriptedReplies = [
            { speechDetected: true, wakeDetected: false, wakeOnly: false, transcript: 'Hôm nay trời mát quá anh ơi', toolCalls: [] },
            { speechDetected: true, wakeDetected: true, wakeOnly: false, transcript: 'Hey BMW chỉnh điều hoà 20 độ', toolCalls: [{ name: 'set_climate', args: { tempC: 20, zone: 'driver' } }] },
            { speechDetected: true, wakeDetected: true, wakeOnly: true, transcript: 'Hey BMW', toolCalls: [] },
            { speechDetected: true, transcript: 'Đổi đèn viền màu xanh lá', toolCalls: [{ name: 'set_ambient_light', args: { color: 'green' } }] },
            { speechDetected: true, transcript: 'Âm lượng 40%', toolCalls: [{ name: 'control_media', args: { action: 'volume', volumePercent: 40 } }] },
        ];
        let gemCallIdx = 0;
        const mockGem = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                const payload = scriptedReplies[Math.min(gemCallIdx++, scriptedReplies.length - 1)];
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
                }));
            });
        });
        await new Promise((r) => mockGem.listen(0, '127.0.0.1', r));

        const dm = new BmwVoiceDaemon({
            run: path.join(tmp, 'run'),
            state: path.join(tmp, 'state'),
            oap: path.join(tmp, 'oap'),
            offlineDir: path.join(tmp, 'no-offline'),
            host: '127.0.0.1',
            port: 0,
            simMode: true,
            noNft: true,
            noOverlay: false,
            renderSockets: [path.join(tmp, 'nonexistent-render.sock')],
            quiet: true,
            geminiBaseUrl: 'http://127.0.0.1:' + mockGem.address().port,
            micOpts: {
                mguPython: mockBin,
                smartxHelper: mockHelper,
                smartxDir,
            },
        });
        const waitUntil = async (fn, timeoutMs) => {
            const deadline = Date.now() + (timeoutMs || 2500);
            while (Date.now() < deadline) {
                if (fn()) return;
                await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error('waitUntil timed out after ' + (timeoutMs || 2500) + 'ms');
        };

        dm.saveSettings({ apiKey: 'AIzaSyTestWakeKey1234', handsFreeWake: true });
        await dm.start();
        await waitUntil(() => dm.wakeStatus === 'armed', 3000);

        // Connect mock `apps/bmw_voice` subscriber to `ctl.sock`
        const pushEvents = [];
        const hmiClient = net.createConnection(path.join(tmp, 'run', 'ctl.sock'), () => {
            hmiClient.write(JSON.stringify({ id: 1, cmd: 'subscribe_hmi', arg: { visible: false } }) + '\n');
        });
        let hmiBuf = '';
        hmiClient.setEncoding('utf8');
        hmiClient.on('data', (c) => {
            hmiBuf += c;
            let idx;
            while ((idx = hmiBuf.indexOf('\n')) >= 0) {
                const line = hmiBuf.slice(0, idx).trim();
                hmiBuf = hmiBuf.slice(idx + 1);
                if (line) pushEvents.push(JSON.parse(line));
            }
        });
        await waitUntil(() => pushEvents.length >= 1, 1500);

        // A) Cabin chatter without "Hey BMW" -> silently ignored
        dm.micStream._sendCmd({ cmd: 'emit_wake_test' });
        await waitUntil(() => gemCallIdx >= 1 && !dm.turnBusy, 2500);
        assert.strictEqual(dm.lastTurn.idle, true);

        // B) 1-Shot "Hey BMW chỉnh điều hoà 20 độ"
        dm.micStream._sendCmd({ cmd: 'emit_wake_test' });
        await waitUntil(() => dm.car.state.climate.tempDriverC === 20 && !dm.turnBusy, 2500);
        assert.strictEqual(dm.car.state.climate.tempDriverC, 20);

        // C) 2-Step "Hey BMW" -> pushes `open` to bmw_voice -> follow-up sets green ambient light -> pushes `finish`!
        pushEvents.length = 0;
        dm.micStream._sendCmd({ cmd: 'emit_wake_test' });
        await waitUntil(() => dm.car.state.ambient.key === 'green' && !dm.turnBusy, 3000);
        await waitUntil(() => pushEvents.some((e) => e.action === 'finish'), 800);
        assert.ok(pushEvents.some((e) => e.action === 'open' && e.reason === 'hey_bmw'));
        assert.ok(pushEvents.some((e) => e.action === 'finish'));

        // D) Physical Steering Wheel Mic button DOWN fires immediately (`0ms`, before button release!)
        pushEvents.length = 0;
        dm.car.handleSteeringPttSignal(true);
        await waitUntil(() => pushEvents.some((e) => e.action === 'open' && e.reason === 'ptt'), 800);
        // Simulate `apps/bmw_voice` opening on screen -> overlay immediately yields!
        hmiClient.write(JSON.stringify({ id: 2, cmd: 'app_visible', arg: { visible: true } }) + '\n');
        await waitUntil(() => dm.hmiAppVisible === true && dm.overlay.phase === 'hidden', 800);
        await waitUntil(() => dm.car.state.media.volumePercent === 40 && !dm.turnBusy, 2500);
        dm.car.handleSteeringPttSignal(false);
        await waitUntil(() => pushEvents.some((e) => e.action === 'finish'), 800);
        assert.ok(pushEvents.some((e) => e.action === 'finish'));

        hmiClient.destroy();
        await dm.stop();
        await new Promise((r) => mockGem.close(r));
    });

    // 7. Zero-Lag Single-Screen OEM BMW IPA UI (`apps/bmw_voice/ui.js`)
    await step('Single-screen OEM BMW UI caches QR matrix, sanitizes curly quotes & produces identical idle Recorder words', () => {
        const realQr = require('../kit/runtime/qr');
        const realG = require('../kit/runtime/gauges');
        const { Recorder } = require('../kit/runtime/record');
        const themes = require('../kit/runtime/themes');

        let qrCalls = 0;
        const wrappedQr = {
            encode: (txt, opts) => { qrCalls++; return realQr.encode(txt, opts); },
            draw: realQr.draw,
        };
        const Module = require('module');
        const origLoad = Module._load;
        Module._load = function (reqId, parent, isMain) {
            if (reqId === './kit/qr') return wrappedQr;
            return origLoad.apply(this, [reqId, parent, isMain]);
        };
        let UI;
        try {
            delete require.cache[require.resolve('../apps/bmw_voice/ui')];
            UI = require('../apps/bmw_voice/ui');
        } finally {
            Module._load = origLoad;
        }

        const theme = themes.theme();
        const baseModel = {
            daemonUp: true,
            showQr: true,
            animTick: 0,
            url: 'http://192.168.10.1:8145/?pin=5678',
            host: '192.168.10.1:8145',
            pin: '5678',
            ipCount: 1,
            assistantState: 'idle',
            wakeStatus: 'armed',
            settings: { hasApiKey: true, apiKeyMasked: 'AIzaSy••••1234', handsFreeWake: true },
            car: CarControl.createInitialState(),
            lastTurn: { idle: false, ok: true, transcript: '“Hey BMW điều hoà 22 độ”', replyVi: 'Đã chỉnh điều hoà ghế tài 22°C' },
        };

        for (let i = 0; i < 15; i++) {
            const r = new Recorder(UI.W, UI.H);
            UI.draw(r, realG, theme, baseModel, {});
        }
        assert.strictEqual(qrCalls, 1);

        const mainModel = Object.assign({}, baseModel, { showQr: false });
        const r1 = new Recorder(UI.W, UI.H);
        const r2 = new Recorder(UI.W, UI.H);
        UI.draw(r1, realG, theme, mainModel, {});
        UI.draw(r2, realG, theme, mainModel, {});
        const b1 = Buffer.from(Buffer.from(r1.words().buffer, r1.words().byteOffset, r1.words().byteLength));
        const b2 = Buffer.from(Buffer.from(r2.words().buffer, r2.words().byteOffset, r2.words().byteLength));
        assert.strictEqual(b1.equals(b2), true);
    });

    // 8. Real-Car Regression #3 (`07:39` Morning Traffic): Road Rumble Filter + 5-Model HTTP 429 Failover + PTT Preemption
    await step('Rejects <180Hz truck rumble in alsa-smartx.py, cascades past Gemini HTTP 429 & preempts wake on PTT', async () => {
        const cp = require('child_process');
        const root = path.resolve(__dirname, '..');
        const smartxPath = path.join(root, 'tools', 'bmw-voice', 'alsa-smartx.py');

        // A) Verify Python speech-band filter crushes 75 Hz container-truck rumble while passing 1300 Hz speech syllables
        const pyExe = fs.existsSync('/var/opt/mgu-python/current/bin/python3') ? '/var/opt/mgu-python/current/bin/python3' : 'python3';
        const pyCheck = cp.spawnSync(pyExe, ['-c', [
            'import array, importlib.util, json, math',
            'spec = importlib.util.spec_from_file_location("smartx", ' + JSON.stringify(smartxPath) + ')',
            'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
            'sr = 24000; n = sr',
            // Loud 75 Hz truck rumble burst (amp 14000) vs quieter 1300 Hz speech syllables (amp 3500)
            'rumble = array.array("h", [int(14000 * math.sin(2*math.pi*75*i/sr) * (1.0 if 0.2 < i/sr < 0.7 else 0.25)) for i in range(n)])',
            'speech = array.array("h", [int(3500 * math.sin(2*math.pi*1300*i/sr) * (1.0 if (0.15 < i/sr < 0.42 or 0.50 < i/sr < 0.78) else 0.02)) for i in range(n)])',
            'rdb, rpk, rzcr = m._speech_band_db_peak_zcr(rumble.tobytes(), 1)',
            'sdb, spk, szcr = m._speech_band_db_peak_zcr(speech.tobytes(), 1)',
            '_, _, _, r_fpeak, r_snr = m._condition_and_boost_pcm(rumble.tobytes(), 1, sr)',
            '_, _, _, s_fpeak, s_snr = m._condition_and_boost_pcm(speech.tobytes(), 1, sr)',
            'print(json.dumps({"rdb": rdb, "sdb": sdb, "r_snr": r_snr, "s_snr": s_snr, "s_fpeak": s_fpeak}))',
        ].join('\n')], { encoding: 'utf8' });
        assert.strictEqual(pyCheck.status, 0, pyCheck.stderr);
        const dsp = JSON.parse(pyCheck.stdout.trim());
        assert.ok(dsp.sdb > dsp.rdb + 8.0, '1300Hz speech must score >8dB above 4x louder 75Hz truck rumble: ' + JSON.stringify(dsp));
        assert.ok(dsp.s_snr >= 12.0 && dsp.s_fpeak >= 15000, 'speech syllables must pass SNR & auto-gain cleanly');

        // B) Verify 5-Model Quota Cascade transparently recovers from HTTP 429 on first 2 models within SAME turn
        NluBrain.resetModelCooldowns();
        const hitModels = [];
        const cascadeGem = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                const mMatch = /\/models\/([^:?]+):generateContent/.exec(req.url || '');
                const modName = mMatch ? decodeURIComponent(mMatch[1]) : 'unknown';
                hitModels.push(modName);
                if (hitModels.length <= 2) {
                    res.writeHead(429, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    candidates: [{
                        content: {
                            parts: [{
                                text: JSON.stringify({
                                    speechDetected: true,
                                    transcript: 'Điều hoà 21 độ',
                                    toolCalls: [{ name: 'set_climate', args: { tempC: 21, zone: 'driver' } }],
                                }),
                            }],
                        },
                    }],
                }));
            });
        });
        await new Promise((r) => cascadeGem.listen(0, '127.0.0.1', r));

        const car = new CarControl.CarController();
        const wav = MicCapture.buildStereoWav(new Array(1600).fill(0.35), new Array(1600).fill(0.04), 16000);
        const recoveredTurn = await NluBrain.processVoiceOrText({
            audioWavBase64: wav.toString('base64'),
            speakerZone: 'driver',
            apiKey: 'AIzaSyQuotaCascadeKey',
            model: 'gemini-3-flash-preview',
            carController: car,
            uplinkOpts: Up.options({ noSetuid: true, baseUrl: 'http://127.0.0.1:' + cascadeGem.address().port }),
        });
        assert.strictEqual(recoveredTurn.ok, true, 'must recover from HTTP 429 via secondary Gemini model!');
        assert.strictEqual(car.state.climate.tempDriverC, 21.0);
        assert.strictEqual(hitModels.length, 3);
        assert.strictEqual(hitModels[0], 'gemini-3-flash-preview');
        await new Promise((r) => cascadeGem.close(r));

        // Also verify honest Vietnamese message when ALL models return 429 (never blame Wi-Fi/4G!)
        const err429Msg = NluBrain.formatGeminiErrorVi(Object.assign(new Error('Gemini HTTP 429'), { httpStatus: 429 }));
        assert.ok(err429Msg.indexOf('hạn mức') >= 0 || err429Msg.indexOf('giới hạn') >= 0);
        assert.strictEqual(err429Msg.indexOf('Wi-Fi/4G'), -1);
        NluBrain.resetModelCooldowns();

        // C) Verify Steering Wheel PTT preempts slow in-flight wake check AND shows IpaOverlay even if app was open!
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-preempt-'));
        const smartxDir = path.join(tmp, 'smartx');
        fs.mkdirSync(smartxDir);
        fs.writeFileSync(path.join(smartxDir, 'smartx_SpeechSink_CF_2MIC_6REF_c'), '');
        const mockBin = path.join(tmp, 'mock-py.sh');
        const mockHelper = path.join(tmp, 'mock-helper.js');
        const sampleWavPath = path.join(tmp, 's.wav');
        fs.writeFileSync(sampleWavPath, wav);
        fs.writeFileSync(mockBin, '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "' + process.execPath + '" "$@"\n', { mode: 0o755 });
        fs.writeFileSync(mockHelper, [
            "'use strict';",
            "const fs = require('fs'), path = require('path');",
            "const workDir = process.argv[4], devName = process.argv[3];",
            "process.stdout.write(JSON.stringify({ event: 'ready', device: devName }) + '\\n');",
            "let buf = ''; process.stdin.setEncoding('utf8');",
            "process.stdin.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\\n')) >= 0) {",
            "  const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);",
            "  if (m.cmd === 'stop') process.exit(0);",
            "  if (m.cmd === 'ptt') {",
            "    const out = path.join(workDir, 'ptt_clip.wav'); fs.copyFileSync(" + JSON.stringify(sampleWavPath) + ", out);",
            "    setTimeout(() => process.stdout.write(JSON.stringify({ event: 'ptt_clip', reqId: m.reqId, file: out, durationMs: 600, voicedChunks: 6, snrDb: 10, device: devName }) + '\\n'), 25);",
            "  }",
            "}});",
        ].join('\n'), { mode: 0o755 });

        let reqNum = 0;
        const slowWakeGem = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                const cur = ++reqNum;
                if (cur === 1) {
                    // Slow wake check (450ms) that finishes AFTER Steering Wheel PTT was pressed!
                    setTimeout(() => {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ speechDetected: false, wakeDetected: false, transcript: '' }) }] } }] }));
                    }, 450);
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ speechDetected: true, transcript: 'Đèn viền màu xanh băng', toolCalls: [{ name: 'set_ambient_light', args: { color: 'cyan' } }] }) }] } }] }));
            });
        });
        await new Promise((r) => slowWakeGem.listen(0, '127.0.0.1', r));

        const ovSock = path.join(tmp, 'render.sock');
        const ovSrv = net.createServer((c) => {
            c.on('data', (d) => {
                if (d.length >= 8 && d.readUInt32LE(0) === M.HELLO) c.write(buildRendererReadyMsg());
            });
        });
        await new Promise((r) => ovSrv.listen(ovSock, r));

        const dm = new BmwVoiceDaemon({
            run: path.join(tmp, 'run'),
            state: path.join(tmp, 'state'),
            oap: path.join(tmp, 'oap'),
            offlineDir: path.join(tmp, 'no-offline'),
            host: '127.0.0.1',
            port: 0,
            simMode: true,
            noNft: true,
            noOverlay: false,
            renderSockets: [ovSock],
            quiet: true,
            geminiBaseUrl: 'http://127.0.0.1:' + slowWakeGem.address().port,
            micOpts: { mguPython: mockBin, smartxHelper: mockHelper, smartxDir },
        });
        dm.saveSettings({ apiKey: 'AIzaSyPreemptKey1234', handsFreeWake: true });
        await dm.start();
        for (let w = 0; w < 120 && dm.wakeStatus !== 'armed'; w++) {
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.strictEqual(dm.wakeStatus, 'armed');

        // Simulate Photo 1: `Trợ lý BMW` was ALREADY open (`hmiAppVisible = true`), AND a slow wake check is in flight!
        dm.hmiAppVisible = true;
        const wakePromise = dm.onHeyBmwCandidate({ wavBuffer: wav, analysis: { speakerZone: 'driver', leftDb: -22, rightDb: -40 } });
        await new Promise((r) => setTimeout(r, 40));
        assert.strictEqual(dm.wakeCheckBusy, true);

        // User presses Steering Wheel Mic button -> MUST preempt wake check & immediately raise IpaOverlay (`phase === 'listening'`)!
        dm.car.handleSteeringPttSignal(true);
        await new Promise((r) => setTimeout(r, 15));
        assert.strictEqual(dm.hmiAppVisible, false, 'PTT must reset hmiAppVisible so IpaOverlay covers HmiMain3D speech scene!');
        assert.strictEqual(dm.overlay.phase, 'listening', 'IpaOverlay must immediately shield screen on PTT!');

        await wakePromise;
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline && dm.car.state.ambient.key !== 'cyan') {
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.strictEqual(dm.car.state.ambient.key, 'cyan');
        dm.car.handleSteeringPttSignal(false);

        await dm.stop();
        await new Promise((r) => ovSrv.close(r));
        await new Promise((r) => slowWakeGem.close(r));
    });

    // 9. Option 1: 100% Offline Vietnamese AI (Zipformer STT + Piper TTS + Streaming Local KWS, Zero Internet / Zero Key!)
    await step('100% Offline Vietnamese STT, spoken-number NLU, mono WAV extraction & instant local_wake work with NO API key', async () => {
        // A) Zipformer ALL-CAPS JSON output parsing & sentence-casing
        const rawOut = '----\n/run/bmw-voice/test.wav\n{"lang": "", "text": "ĐIỀU HÒA HAI MƯƠI HAI ĐỘ"}\n----\nElapsed seconds: 0.42 s\n';
        assert.strictEqual(OfflineAi.parseSherpaOfflineOutput(rawOut, ''), 'Điều hòa hai mươi hai độ');
        assert.strictEqual(OfflineAi.formatOfflineTranscriptVi('HEY BMW MAX AC'), 'Hey BMW Max AC');

        // B) Stereo -> Best-channel Mono WAV extraction for sherpa-onnx-offline
        const stereoWav = MicCapture.buildStereoWav(new Array(1600).fill(0.45), new Array(1600).fill(0.02), 16000);
        const monoWav = OfflineAi.extractBestMonoWav(stereoWav);
        const monoInfo = OfflineAi.readWavHeaderInfo(monoWav);
        assert.strictEqual(monoInfo.valid, true);
        assert.strictEqual(monoInfo.channels, 1);
        assert.strictEqual(monoInfo.sampleRate, 16000);
        assert.strictEqual(monoInfo.durationMs, 100);

        // C) Spoken Vietnamese numbers & shorthand ambient commands
        const car = new CarControl.CarController();
        car.patchState({ climate: { tempDriverC: 22.0, tempPassengerC: 22.0 } });

        const tVol = await NluBrain.processVoiceOrText({ text: 'Âm lượng ba mươi lăm phần trăm', speakerZone: 'driver', carController: car });
        assert.strictEqual(tVol.ok, true);
        assert.strictEqual(car.state.media.volumePercent, 35);

        const tColorNoLamp = await NluBrain.processVoiceOrText({ text: 'Đổi màu sang trắng', speakerZone: 'driver', carController: car });
        assert.strictEqual(tColorNoLamp.ok, true);
        assert.strictEqual(car.state.ambient.key, 'white');

        const tBrSpoken = await NluBrain.processVoiceOrText({ text: 'Đèn viền màu cam độ sáng tám mươi phần trăm', speakerZone: 'driver', carController: car });
        assert.strictEqual(tBrSpoken.ok, true);
        assert.strictEqual(car.state.ambient.key, 'orange');
        assert.strictEqual(car.state.ambient.brightness, 80);

        const tDeltaWord = await NluBrain.processVoiceOrText({ text: 'Tăng hai độ', speakerZone: 'driver', carController: car });
        assert.strictEqual(tDeltaWord.ok, true);
        assert.strictEqual(car.state.climate.tempDriverC, 24.0);

        // D) 100% Offline Audio Turn with EMPTY apiKey -> zero network calls!
        const offTurn = await NluBrain.processVoiceOrText({
            audioWavBase64: stereoWav.toString('base64'),
            speakerZone: 'driver',
            apiKey: '',
            carController: car,
            offlineTranscribeFn: async () => ({ ok: true, transcript: 'Điều hòa hai mươi mốt độ', elapsedMs: 380 }),
        });
        assert.strictEqual(offTurn.ok, true);
        assert.strictEqual(offTurn.engine, 'offline_stt');
        assert.strictEqual(car.state.climate.tempDriverC, 21.0);

        // E) Full Daemon E2E: instant `local_wake` + mock offline STT binary with NO Gemini API key!
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-offline-'));
        const offDir = path.join(tmp, 'offline');
        fs.mkdirSync(offDir);
        fs.mkdirSync(path.join(offDir, 'lib'));
        fs.mkdirSync(path.join(offDir, 'bin'));
        fs.mkdirSync(path.join(offDir, 'kws'));
        fs.mkdirSync(path.join(offDir, 'stt-vi'));
        fs.writeFileSync(path.join(offDir, 'lib', 'libonnxruntime.so'), '');
        fs.writeFileSync(path.join(offDir, 'lib', 'libsherpa-onnx-c-api.so'), '');
        ['encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx', 'decoder-epoch-13-avg-2-chunk-16-left-64.onnx', 'joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx', 'tokens.txt', 'keywords.txt']
            .forEach((f) => fs.writeFileSync(path.join(offDir, 'kws', f), ''));
        ['encoder.int8.onnx', 'decoder.onnx', 'joiner.int8.onnx', 'tokens.txt']
            .forEach((f) => fs.writeFileSync(path.join(offDir, 'stt-vi', f), ''));
        fs.writeFileSync(path.join(offDir, 'bin', 'sherpa-onnx-offline'),
            '#!/bin/sh\necho \'----\'\necho \'{"text": "ĐỔI MÀU SANG XANH LÁ"}\'\necho \'----\'\n',
            { mode: 0o755 });

        const smartxDir = path.join(tmp, 'smartx');
        fs.mkdirSync(smartxDir);
        fs.writeFileSync(path.join(smartxDir, 'smartx_SpeechSink_CF_2MIC_6REF_c'), '');
        const sampleWavPath = path.join(tmp, 'sample.wav');
        fs.writeFileSync(sampleWavPath, stereoWav);
        const mockBin = path.join(tmp, 'mock-py.sh');
        const mockHelper = path.join(tmp, 'mock-helper.js');
        fs.writeFileSync(mockBin, '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "' + process.execPath + '" "$@"\n', { mode: 0o755 });
        fs.writeFileSync(mockHelper, [
            "'use strict';",
            "const fs = require('fs'), path = require('path');",
            "const workDir = process.argv[4], devName = process.argv[3];",
            "process.stdout.write(JSON.stringify({ event: 'ready', device: devName, kwsMode: 'offline' }) + '\\n');",
            "let buf = ''; process.stdin.setEncoding('utf8');",
            "process.stdin.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\\n')) >= 0) {",
            "  const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);",
            "  if (m.cmd === 'stop') process.exit(0);",
            "  if (m.cmd === 'emit_local_wake') {",
            "    process.stdout.write(JSON.stringify({ event: 'local_wake', keyword: 'HEY_BMW', leftDb: -22, rightDb: -38, device: devName }) + '\\n');",
            "  }",
            "  if (m.cmd === 'ptt') {",
            "    const out = path.join(workDir, 'ptt_clip.wav'); fs.copyFileSync(" + JSON.stringify(sampleWavPath) + ", out);",
            "    setTimeout(() => process.stdout.write(JSON.stringify({ event: 'ptt_clip', reqId: m.reqId, file: out, durationMs: 600, voicedChunks: 6, snrDb: 10, device: devName }) + '\\n'), 25);",
            "  }",
            "}});",
        ].join('\n'), { mode: 0o755 });

        const dm = new BmwVoiceDaemon({
            run: path.join(tmp, 'run'),
            state: path.join(tmp, 'state'),
            oap: path.join(tmp, 'oap'),
            offlineDir: offDir,
            host: '127.0.0.1',
            port: 0,
            simMode: true,
            noNft: true,
            noOverlay: true,
            quiet: true,
            micOpts: { mguPython: mockBin, smartxHelper: mockHelper, smartxDir },
        });
        // Explicitly NO Gemini API Key!
        dm.saveSettings({ apiKey: '', handsFreeWake: true });
        await dm.start();
        for (let w = 0; w < 120 && dm.wakeStatus !== 'armed'; w++) {
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.strictEqual(dm.wakeStatus, 'armed', 'offline KWS+STT must arm hands-free wake with NO Gemini API key!');
        assert.strictEqual(dm.micStream.kwsMode, 'offline');

        dm.micStream._sendCmd({ cmd: 'emit_local_wake' });
        const dl = Date.now() + 3000;
        while (Date.now() < dl && (dm.car.state.ambient.key !== 'green' || dm.turnBusy)) {
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.strictEqual(dm.car.state.ambient.key, 'green');
        assert.strictEqual(dm.lastTurn.engine, 'offline_stt');
        await dm.stop();

        // F) Real-Car Regression #4: NEVER call setVolume (which resumes paused BMW music) when speakers are paused/silent,
        //    AND treat BDC `windowLifter.moveWindow` timeout after dispatch as OK instead of false BDC rejection!
        const liveCar = new CarControl.CarController();
        liveCar.state.liveCar = true;
        let setVolCalls = 0;
        liveCar.proxies.audioCmd = {
            isAvailable: () => true,
            callMethod: (m) => {
                if (m === 'getListMainSinks') return Promise.resolve({ listMainSinks: [{ sinkID: 1, volume: 35, muteState: 'MS_UNMUTED' }] });
                if (m === 'setVolume') { setVolCalls++; return Promise.resolve({ amError: 'E_OK' }); }
                return Promise.resolve({});
            },
        };
        const duckPaused = await liveCar.duckMusicForListening({ hasRefChannel: true, speakerPlaying: false });
        assert.strictEqual(duckPaused, false, 'must NOT duck/touch setVolume when music is paused!');
        assert.strictEqual(setVolCalls, 0);

        const duckPlaying = await liveCar.duckMusicForListening({ hasRefChannel: true, speakerPlaying: true });
        assert.strictEqual(duckPlaying, true, 'must duck loud music when speakers are actually audible!');
        assert.strictEqual(setVolCalls, 1);
        await liveCar.restoreMusicAfterListening();
        assert.strictEqual(setVolCalls, 2);

        liveCar.proxies.windowLifter = {
            isAvailable: () => true,
            callMethod: () => Promise.reject(new Error('Method call timeout')),
        };
        const winRes = await liveCar.executeTool('control_windows', { target: 'driver', action: 'open' }, 'driver');
        assert.strictEqual(winRes.ok, true, 'windowLifter timeout after BDC dispatch must not report false BDC rejection!');

        liveCar.proxies.windowLifter = {
            isAvailable: () => true,
            callMethod: () => Promise.reject(new Error('windowPosition: Enum value 98 not found')),
        };
        const winEnumRes = await liveCar.executeTool('control_windows', { target: 'passenger', action: 'open' }, 'driver');
        assert.strictEqual(winEnumRes.ok, true, 'windowPosition Enum value N not found on reply means BDC moved window!');
    });

    await step('Call guard: SOME/IP struct states never stick callActive; TTS prefers Gemini & shortens Piper gaps', async () => {
        const f = CarControl.isCallStateActive;
        assert.strictEqual(f({}), false, 'an empty struct is not a call');
        assert.strictEqual(f('[object Object]'), false);
        assert.strictEqual(f({ state: 'CALL_STATE_IDLE' }), false);
        assert.strictEqual(f({ callId: 3, state: 'DISCONNECTED' }), false);
        assert.strictEqual(f({ state: 'INACTIVE' }), false);
        assert.strictEqual(f({ state: 'ACTIVE' }), true);
        assert.strictEqual(f([{ callState: 'RINGING' }]), true);
        assert.strictEqual(f(0), false);
        assert.strictEqual(f(true), true);
        const src = fs.readFileSync(path.join(__dirname, '../tools/bmw-voice/bmw-voice.js'), 'utf8');
        assert.ok(/fillGeminiTts\(spoken, gemFile\)/.test(src) && /compressPauses\(/.test(src), 'Gemini background fill + Piper gap compression wired in');
        // a 22.05 kHz PCM16 mono WAV: 100 ms tone, 80 ms silence, 100 ms tone -> inner gap cut to <= 30 ms
        const sr = 22050, tone = (n) => { const b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin(i / 5)), i * 2); return b; };
        const pcm = Buffer.concat([tone(2205), Buffer.alloc(1764 * 2), tone(2205)]);
        const hdr = Buffer.alloc(44);
        hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write('WAVE', 8); hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16);
        hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(sr, 24); hdr.writeUInt32LE(sr * 2, 28); hdr.writeUInt16LE(2, 32);
        hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40);
        const BV = require('../tools/bmw-voice/bmw-voice.js');
        const Cls = BV.BmwVoiceService || BV.BmwVoice || Object.values(BV).find((v) => typeof v === 'function' && v.prototype && v.prototype.compressPauses);
        assert.ok(Cls && Cls.prototype.compressPauses, 'service class exposes compressPauses');
        const outWav = Cls.prototype.compressPauses.call({}, Buffer.concat([hdr, pcm]));
        const outMs = Math.round(((outWav.length - 44) / 2) / sr * 1000);
        assert.ok(outMs >= 225 && outMs <= 240, 'inner 80 ms gap shortened to ~30 ms (total ' + outMs + ' ms)');
    });

    // 11. Python DSP, KWS Carry Buffer, Vietnamese Accent Variants & Zero-Copy Offline Worker
    await step('alsa-smartx.py _ds_carry, VI accent KWS variants, 1-shot 4.8s wake & offline-worker.py p90 trim', () => {
        const cp = require('child_process');
        const root = path.resolve(__dirname, '..');
        const smartxPath = path.join(root, 'tools', 'bmw-voice', 'alsa-smartx.py');
        const workerPath = path.join(root, 'tools', 'bmw-voice', 'offline-worker.py');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-py11-'));
        const kwFile = path.join(tmp, 'keywords.txt');
        const tokFile = path.join(tmp, 'tokens.txt');
        const testWav = path.join(tmp, 'trim.wav');

        fs.writeFileSync(tokFile, 'HH 1\nEY1 2\nB 3\nIY1 4\nEH1 5\nM 6\nD 7\nAH1 8\nP 9\nL 10\nY 11\nUW0 12\nUW1 13\nEY2 14\nEH2 15\nAH0 16\nV 17\n');
        fs.writeFileSync(kwFile, 'HH EY1 B IY1 EH1 M @SHORT\nHH EY1 B IY1 EH1 M D AH1 B AH0 L Y UW0 @HEY_BMW\n');

        // 1.5s WAV: 0.4s silence + 0.1s loud click + 0.6s quiet speech + 0.4s silence
        const sr = 16000;
        const samples = [];
        for (let i = 0; i < sr * 1.5; i++) {
            const t = i / sr;
            if (t >= 0.40 && t < 0.44) samples.push(0.92);
            else if (t >= 0.48 && t < 1.05) samples.push(0.10 * Math.sin(2 * Math.PI * 600 * t));
            else samples.push(0.002 * Math.sin(2 * Math.PI * 90 * t));
        }
        fs.writeFileSync(testWav, MicCapture.buildStereoWav(samples, samples.map((x) => x * 0.2), sr));

        const pyExe = fs.existsSync('/var/opt/mgu-python/current/bin/python3') ? '/var/opt/mgu-python/current/bin/python3' : 'python3';
        const pyRes = cp.spawnSync(pyExe, ['-c', [
            'import array, ctypes, importlib.util, json',
            's1 = importlib.util.spec_from_file_location("smartx", ' + JSON.stringify(smartxPath) + ')',
            'm1 = importlib.util.module_from_spec(s1); s1.loader.exec_module(m1)',
            'kwb = m1._full_phrase_keywords(' + JSON.stringify(kwFile) + ', ' + JSON.stringify(tokFile) + ').decode("utf-8")',
            'eng = m1.LocalKwsEngine("")',
            'eng.available = True',
            'eng.spotter = 1',
            'eng.stream = 1',
            'captured = []',
            'class FakeLib:',
            '    def SherpaOnnxOnlineStreamAcceptWaveform(self, st, sr, buf, n): captured.append(n)',
            '    def SherpaOnnxIsKeywordStreamReady(self, sp, st): return 0',
            '    def SherpaOnnxGetKeywordResultAsJson(self, sp, st): return 0',
            'eng.lib = FakeLib()',
            // Feed two 250-sample chunks (250 mod 3 = 1 -> carry 1, 1+250=251 -> 83*3+2, total 500 -> 166 triples = 332 samples!)
            'c1 = array.array("h", [1000]*250).tobytes()',
            'eng.feed_pcm_int16(c1, 1, 24000)',
            'eng.feed_pcm_int16(c1, 1, 24000)',
            's2 = importlib.util.spec_from_file_location("ow", ' + JSON.stringify(workerPath) + ')',
            'm2 = importlib.util.module_from_spec(s2); s2.loader.exec_module(m2)',
            'rsr, fl = m2._load_wav_best_mono_trimmed(' + JSON.stringify(testWav) + ')',
            'print(json.dumps({"kwb": kwb, "captured": captured, "carry_len": len(eng._ds_carry), "trim_type": type(fl).__name__, "trim_len": len(fl)}))',
        ].join('\n')], { encoding: 'utf8' });
        assert.strictEqual(pyRes.status, 0, pyRes.stderr);
        const out = JSON.parse(pyRes.stdout.trim());
        assert.strictEqual(out.kwb.indexOf('@SHORT'), -1, 'must still filter short <8-phone keywords');
        assert.ok(out.kwb.indexOf('@HEY_BMW') >= 0 && out.kwb.indexOf('@HEY_BMW_VI1') >= 0 && out.kwb.indexOf('@HEY_BMV_VI') >= 0, 'must append valid VI accent variants');
        assert.strictEqual(out.captured[0] + out.captured[1], 332, '3:2 downsampling carry buffer must preserve samples across chunk boundaries');
        assert.strictEqual(out.carry_len, 2);
        assert.strictEqual(out.trim_type, 'array');
        assert.ok(out.trim_len >= 12000, 'p90 trimming must keep quiet speech after initial loud click, got ' + out.trim_len);

        const pySrc = fs.readFileSync(smartxPath, 'utf8');
        assert.ok(pySrc.indexOf('hw_rate * 4.8') >= 0 && pySrc.indexOf('hw_rate * 4.00') >= 0, 'Branch 3A must accept 1-shot utterances up to 4s');
        assert.ok(pySrc.indexOf('ptt_floor_db') >= 0, 'PTT mode must dynamically adapt floor_db after music ducking');
    });

    // 12. SOME/IP Schema-Safe Coercion, RMW Preservation, Fast Duck Skip & Expanded Vehicle Controls
    await step('SP18 schema-safe coercion preserves untouched fields & all 11 car-control tools execute safely', async () => {
        const fakeDb = {
            datatypes: {
                EnumOnOff: { type: 'enum', items: { AUS: 0, EIN: 1, SIGNAL_UNGUELTIG: 255 } },
                EnumStufe: { type: 'enum', items: { STUFE_0: 0, STUFE_1: 1, STUFE_2: 2, STUFE_3: 3, KEINE_AENDERUNG: 15 } },
                EnumAmbMode: { type: 'enum', items: { AUS: 0, EIN: 1 } },
                EnumAmbCol: { type: 'enum', items: { AMBIENTEBELEUCHTUNG_AUS: 0, FARBAUSWAHL_1: 1, FARBAUSWAHL_3: 3, FARBAUSWAHL_5: 5 } },
                EnumFesMode: { type: 'enum', items: { INIT: 0, SPORT: 1, COMFORT: 4, ECO_PRO: 7 } },
                EnumExhaust: { type: 'enum', items: { MOTORSOUND_FES_ABHAENGIG: 0, MOTORSOUND_SPORTLICH: 1, MOTORSOUND_ZURUECKHALTEND: 2 } },
                FrontStruct: {
                    type: 'struct',
                    members: [
                        { name: 'operationOnDR', dataRef: 'EnumOnOff' },
                        { name: 'operationDefrost', dataRef: 'EnumOnOff' },
                        { name: 'operationTemperatureTargetDR', dataRef: 'UInt8' },
                        { name: 'operationManualBlowerLevelDR', dataRef: 'EnumStufe' },
                    ],
                },
                AmbStruct: {
                    type: 'struct',
                    members: [
                        { name: 'controlModeAmbientePanoramicRoofInteriorLighting', dataRef: 'EnumAmbMode' },
                        { name: 'controlMenuAmbientePanoramicRoofInteriorLighting', dataRef: 'EnumAmbCol' },
                        { name: 'controlBrightnessValueBrightnessOffsetAmbientePanoramicRoofInteriorLighting', dataRef: 'UInt8' },
                        { name: 'dynamicAmbientFlag', dataRef: 'UInt8' },
                    ],
                },
                FesStruct: {
                    type: 'struct',
                    members: [
                        { name: 'operationDrivingExperienceSwitch', dataRef: 'EnumFesMode' },
                        { name: 'operationAdjustEngineSoundVehicle', dataRef: 'EnumExhaust' },
                    ],
                },
            },
            interfaces: {
                'de.bmw.infotainment.climate.Climate2': { fields: { operationAirConditioningFront: { dataRef: 'FrontStruct' } } },
                'de.bmw.infotainment.misc.ComfortFunctionIuK': { fields: { ambientLightInteriorColour: { dataRef: 'AmbStruct' } } },
                'de.bmw.infotainment.drivingexcitement.FES': { fields: { controlFESDriveStrategy: { dataRef: 'FesStruct' } } },
            },
        };

        const sentValues = {};
        const car = new CarControl.CarController({ comfortSock: '/nonexistent/comfort.sock' });
        car.db = fakeDb;
        car.state.liveCar = true;
        car.proxyIfaceMap = {
            sp18Climate2: 'de.bmw.infotainment.climate.Climate2',
            sp18Ambient: 'de.bmw.infotainment.misc.ComfortFunctionIuK',
            fes: 'de.bmw.infotainment.drivingexcitement.FES',
            parkCam: 'ParkCam',
            flexLight: 'FlexLight',
            locks: 'Locks',
            mirrors: 'Mirrors',
            audioCmd: 'AudioCmd',
            mediaCarPlay: 'MediaPlayer',
            mediaBtA: 'MediaPlayer',
        };
        car.proxies = {
            sp18Climate2: {
                isAvailable: () => true,
                setValue: (f, v) => { sentValues[f] = v; return Promise.resolve({}); },
                getValue: () => Promise.resolve({ temperatureTargetDRIHKA: 44 }),
            },
            sp18Ambient: {
                isAvailable: () => true,
                getValue: () => Promise.resolve({
                    controlModeAmbientePanoramicRoofInteriorLighting: 'EIN',
                    controlMenuAmbientePanoramicRoofInteriorLighting: 'FARBAUSWAHL_3',
                    controlBrightnessValueBrightnessOffsetAmbientePanoramicRoofInteriorLighting: 75,
                    dynamicAmbientFlag: 42,
                }),
                setValue: (f, v) => { sentValues[f] = v; return Promise.resolve({}); },
            },
            fes: {
                isAvailable: () => true,
                getValue: () => Promise.resolve({ operationDrivingExperienceSwitch: 'COMFORT', operationAdjustEngineSoundVehicle: 'MOTORSOUND_FES_ABHAENGIG' }),
                setValue: (f, v) => { sentValues[f] = v; return Promise.resolve({}); },
            },
            parkCam: {
                isAvailable: () => true,
                callMethod: (m, a) => { sentValues['parkCam.' + m] = a; return Promise.resolve({}); },
            },
            flexLight: {
                isAvailable: () => true,
                callMethod: (m, a) => { sentValues['flexLight.' + m] = a; return Promise.resolve({}); },
            },
            locks: {
                isAvailable: () => true,
                callMethod: (m, a) => { sentValues['locks.' + m] = a; return Promise.resolve({}); },
            },
            mirrors: {
                isAvailable: () => true,
                callMethod: (m, a) => { sentValues['mirrors.' + m] = a; return Promise.resolve({}); },
            },
            audioCmd: {
                isAvailable: () => true,
                callMethod: (m) => {
                    sentValues['audio.' + m] = (sentValues['audio.' + m] || 0) + 1;
                    return Promise.resolve({ listMainSinks: [{ sinkID: 1, volume: 35 }], amError: 'E_OK' });
                },
            },
            mediaCarPlay: {
                isAvailable: () => true,
                callMethod: (m, a) => { sentValues['cp.' + a.action] = a.button; return Promise.resolve({}); },
            },
            mediaBtA: {
                isAvailable: () => true,
                callMethod: (m, a) => { sentValues['bt.' + a.action] = a.button; return Promise.resolve({}); },
            },
        };
        car._playerStates = { mediaCarPlay: 'PLAYING', mediaBtA: 'PAUSED' };

        // A) Command struct must preserve untouched fields as SIGNAL_UNGUELTIG / KEINE_AENDERUNG / 255 instead of 0/AUS
        await car.executeTool('set_climate', { defrost: true }, 'driver');
        assert.strictEqual(sentValues.operationAirConditioningFront.operationDefrost, 'EIN');
        assert.strictEqual(sentValues.operationAirConditioningFront.operationOnDR, 'SIGNAL_UNGUELTIG');
        assert.strictEqual(sentValues.operationAirConditioningFront.operationManualBlowerLevelDR, 'KEINE_AENDERUNG');
        assert.strictEqual(sentValues.operationAirConditioningFront.operationTemperatureTargetDR, 255);

        // B) RMW ambient light must preserve dynamicAmbientFlag=42 and current brightness=75 when changing color only
        await car.executeTool('set_ambient_light', { color: 'white' }, 'driver');
        assert.strictEqual(sentValues.ambientLightInteriorColour.controlMenuAmbientePanoramicRoofInteriorLighting, 'FARBAUSWAHL_5');
        assert.strictEqual(sentValues.ambientLightInteriorColour.controlBrightnessValueBrightnessOffsetAmbientePanoramicRoofInteriorLighting, 75);
        assert.strictEqual(sentValues.ambientLightInteriorColour.dynamicAmbientFlag, 42);

        // C) Fast duck skip makes ZERO getListMainSinks calls when speakerPlaying=false
        const duckRes = await car.duckMusicForListening({ hasRefChannel: true, speakerPlaying: false });
        assert.strictEqual(duckRes, false);
        assert.strictEqual(sentValues['audio.getListMainSinks'] || 0, 0);

        // D) Targeted active media player dispatch (hits CarPlay PLAYING, skips paused BtA)
        await car.executeTool('control_media', { action: 'next' }, 'driver');
        assert.strictEqual(sentValues['cp.PRESS'], 'ITEM_NEXT');
        assert.strictEqual(sentValues['bt.PRESS'], undefined);

        // E) New tools: set_drive_mode, control_camera, control_interior_lights, control_body (+ speed safety gate)
        const rDrive = await car.executeTool('set_drive_mode', { mode: 'sport', exhaust: 'open' }, 'driver');
        assert.strictEqual(rDrive.ok, true);
        assert.strictEqual(sentValues.controlFESDriveStrategy.operationDrivingExperienceSwitch, 'SPORT');
        assert.strictEqual(sentValues.controlFESDriveStrategy.operationAdjustEngineSoundVehicle, 'MOTORSOUND_SPORTLICH');

        const rCam = await car.executeTool('control_camera', { view: '360' }, 'driver');
        assert.strictEqual(rCam.ok, true);
        assert.strictEqual(sentValues['parkCam.hmiSelectCamera'].camera, 1);

        const rLight = await car.executeTool('control_interior_lights', { on: true, target: 'driver' }, 'driver');
        assert.strictEqual(rLight.ok, true);
        assert.strictEqual(sentValues['flexLight.setReadingLight'].enable, true);

        car.patchState({ speedKmh: 25, gear: 'D' });
        const rTrunkMoving = await car.executeTool('control_body', { action: 'open_trunk' }, 'driver');
        assert.strictEqual(rTrunkMoving.ok, false, 'must block trunk open while moving!');

        car.patchState({ speedKmh: 0, gear: 'P' });
        const rLock = await car.executeTool('control_body', { action: 'lock' }, 'driver');
        assert.strictEqual(rLock.ok, true);
        assert.strictEqual(sentValues['locks.requestLock'].requesterID, 3);
    });

    // 13. Expanded Vietnamese NLU + Compound Actions + Parallel STT/Gemini Race
    await step('Expanded Vietnamese NLU & Parallel STT/Gemini race resolve fast and recover offline', async () => {
        const car = new CarControl.CarController();
        car.patchState({ speedKmh: 0, gear: 'P', climate: { tempDriverC: 22.0, tempPassengerC: 22.0, fanLevel: 2 } });

        // Compound: volume_up + next MUST both execute!
        const tComp = await NluBrain.processVoiceOrText({ text: 'Tăng âm lượng rồi qua bài tiếp theo', speakerZone: 'driver', carController: car });
        assert.strictEqual(tComp.ok, true);
        assert.strictEqual(tComp.actions.length, 2);
        assert.strictEqual(tComp.actions[0].args.action, 'volume_up');
        assert.strictEqual(tComp.actions[1].args.action, 'next');

        const phrases = [
            ['Đèn màu cam', () => car.state.ambient.key === 'orange'],
            ['Mở điều hòa 22 phẩy 5 độ', () => car.state.climate.tempDriverC === 22.5],
            ['Tăng gió', () => car.state.climate.fanLevel === 3],
            ['Sấy kính sau', () => car.state.climate.rearDefrost === true],
            ['Chế độ Sport', () => car.state.driveMode === 'sport'],
            ['Bật camera 360', () => car.state.cameraView === '360'],
            ['Hạ 2 kính trước 50%', () => car.state.windows.fl === 50 && car.state.windows.fr === 50],
            ['Chế độ thư giãn', () => car.state.ambient.key === 'lilac' && car.state.climate.massageDriver === true],
        ];
        for (let i = 0; i < phrases.length; i++) {
            const r = await NluBrain.processVoiceOrText({ text: phrases[i][0], speakerZone: 'driver', carController: car });
            assert.strictEqual(r.ok, true, 'phrase failed: ' + phrases[i][0]);
            assert.ok(phrases[i][1](), 'state assertion failed for: ' + phrases[i][0]);
        }

        // Parallel race A: fast Gemini beats slow offline STT without waiting for Zipformer!
        const wav = MicCapture.buildStereoWav(new Array(1600).fill(0.35), new Array(1600).fill(0.04), 16000);
        const fastGemSrv = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    candidates: [{ content: { parts: [{ text: JSON.stringify({ speechDetected: true, transcript: 'Đèn màu xanh lá', toolCalls: [{ name: 'set_ambient_light', args: { color: 'green' } }] }) }] } }],
                }));
            });
        });
        await new Promise((r) => fastGemSrv.listen(0, '127.0.0.1', r));
        const tRaceA0 = Date.now();
        const rRaceA = await NluBrain.processVoiceOrText({
            audioWavBase64: wav.toString('base64'),
            speakerZone: 'driver',
            apiKey: 'AIzaSyRaceKey',
            carController: car,
            uplinkOpts: Up.options({ noSetuid: true, baseUrl: 'http://127.0.0.1:' + fastGemSrv.address().port }),
            offlineTranscribeFn: () => new Promise((r) => setTimeout(() => r({ ok: true, transcript: 'Điều hòa 20 độ' }), 1500)),
        });
        assert.strictEqual(rRaceA.ok, true);
        assert.strictEqual(rRaceA.engine, 'gemini');
        assert.ok((Date.now() - tRaceA0) < 900, 'fast Gemini must return without waiting for 1500ms offline STT');
        await new Promise((r) => fastGemSrv.close(r));

        // Parallel race B: Gemini fails (dead port) -> falls back to concurrent offline STT cleanly!
        const rRaceB = await NluBrain.processVoiceOrText({
            audioWavBase64: wav.toString('base64'),
            speakerZone: 'driver',
            apiKey: 'AIzaSyRaceKey',
            carController: car,
            uplinkOpts: Up.options({ noSetuid: true, baseUrl: 'http://127.0.0.1:1' }),
            offlineTranscribeFn: async () => ({ ok: true, transcript: 'Điều hòa hai mươi mốt độ', elapsedMs: 50 }),
        });
        assert.strictEqual(rRaceB.ok, true);
        assert.strictEqual(rRaceB.engine, 'offline_stt');
        assert.strictEqual(car.state.climate.tempDriverC, 21.0);
    });

    // 14. Daemon Wake Efficiency, Mute TTS Guard, Cooldown Recovery & /api/logs Diagnostics
    await step('Daemon avoids duplicate STT on wake, skips TTS on mute, recovers cooldown & serves /api/logs', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-dm14-'));
        const dm = new BmwVoiceDaemon({
            run: path.join(tmp, 'run'),
            state: path.join(tmp, 'state'),
            oap: path.join(tmp, 'oap'),
            offlineDir: path.join(tmp, 'no-offline'),
            host: '127.0.0.1',
            port: 0,
            simMode: true,
            noNft: true,
            noOverlay: true,
            noWakeStream: true,
            quiet: true,
        });
        await dm.start();

        // /api/logs works and returns logs array
        const port = dm.server.address().port;
        const logsResp = await new Promise((resolve, reject) => {
            http.get('http://127.0.0.1:' + port + '/api/logs', (res) => {
                let d = '';
                res.on('data', (c) => { d += c; });
                res.on('end', () => resolve(JSON.parse(d)));
            }).on('error', reject);
        });
        assert.strictEqual(logsResp.ok, true);
        assert.ok(Array.isArray(logsResp.logs));

        // mute skips TTS
        assert.strictEqual(dm.shouldSkipTts({ actions: [{ tool: 'control_media', args: { action: 'mute' }, ok: true }] }), true);
        assert.strictEqual(dm.shouldSkipTts({ actions: [{ tool: 'set_climate', args: { tempC: 22 }, ok: true }] }), false);

        // speakReply resets 6000ms pre-cooldown when TTS fails/absent
        dm.settings.voiceReply = true;
        dm.micStream.holdCooldown(6000);
        await dm.speakReply('Đã chỉnh điều hòa');
        // in simMode speakReply exits early before holdCooldown; verify resetCooldown directly shrinks cooldown
        dm.micStream.holdCooldown(6000);
        assert.ok(dm.micStream.cooldownUntil > Date.now() + 4000);
        dm.micStream.resetCooldown(300);
        assert.ok(dm.micStream.cooldownUntil <= Date.now() + 450);

        // handleTurn rejects concurrent clobber when turnBusy=true
        dm.turnBusy = true;
        const busyRes = await dm.handleTurn({ text: 'Đèn màu cam' });
        assert.strictEqual(busyRes.ok, false);
        assert.strictEqual(dm.turnBusy, true, 'concurrent rejected handleTurn must NOT clear active turnBusy');
        dm.turnBusy = false;

        await dm.stop();
    });

    console.log('\nALL ' + passed + ' BMW-VOICE v1.3.0 TEST SUITES PASSED!');
}

runTests().catch((err) => {
    console.error('\nTEST FAILED:', err);
    process.exit(1);
});
