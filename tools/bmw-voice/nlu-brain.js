'use strict';
/**
 * nlu-brain.js - Deterministic Vietnamese NLU + Grounded Gemini Audio & "Hey BMW" Decoder (`bmw-voice` `v1.1.1`).
 *
 * Anti-Hallucination Architecture:
 *   1. Zero example sentences in Gemini system prompts (`temperature: 0.0`) so Gemini can NEVER parrot or append
 *      example commands onto unrelated speech or mic checks.
 *   2. Explicit Mic-Test recognizer ("Alo", "Mày nghe tao nói không?", "Nghe rõ không?"): responds cleanly confirming
 *      the ceiling mic is working with ZERO hardware calls, stripping any hallucinated trailing sentence.
 *   3. Deterministic Transcript Grounding (`groundToolCallsAgainstTranscript`):
 *      - Always prefers deterministic `parseOfflineVietnamese(transcript)` over raw LLM `toolCalls`.
 *      - Blocks any LLM `toolCalls` whose target domain keywords or numeric values (`tempC`, `fanLevel`,
 *        `volumePercent`, `brightness`) do not actually appear in `transcript`!
 *
 * Node 8 (ES2017) compatible.
 */
const Up = require('./uplink');
const OfflineAi = require('./offline-ai');

const TOOL_CATALOG_LINES = [
    'DANH SÁCH 11 NHÓM CÔNG CỤ DUY NHẤT ĐƯỢC PHÉP GỌI KHI NGƯỜI NÓI YÊU CẦU RÕ RÀNG:',
    '1. set_climate: {systemOn?:bool, auto?:bool, maxAc?:bool, defrost?:bool, rearDefrost?:bool, tempC?:16|18..28, deltaTempC?:-3..3, zone?:"driver"|"passenger"|"both", fanLevel?:1..5, deltaFan?:-1|1, freshAir?:bool, sync?:bool}',
    '2. set_seat_comfort: {seat?:"driver"|"passenger"|"both", heatingLevel?:0..3, deltaHeat?:-1|1, coolingLevel?:0..3, deltaCool?:-1|1, massage?:bool, wheelHeat?:bool}',
    '3. set_ambient_light: {on?:bool, color?:"bronze"|"bronze_white"|"orange"|"orange_white"|"white"|"blue"|"cyan"|"green"|"green_white"|"lilac"|"lilac_white"|"red", brightness?:10..100, deltaBrightness?:-25..25}',
    '4. control_media: {action:"volume"|"volume_up"|"volume_down"|"mute"|"unmute"|"play"|"pause"|"next"|"previous", volumePercent?:0..100, deltaPercent?:-30..30}',
    '5. control_windows: {target:"driver"|"passenger"|"front"|"rear"|"all"|"sunroof"|"sunshade"|"sunblinds", action:"open"|"close"|"vent", percent?:0..100}',
    '6. query_vehicle_status: {topic?:"all"|"tyres"|"fuel"|"temp"|"battery"|"climate"}',
    '7. set_drive_mode: {mode?:"comfort"|"sport"|"eco"|"adaptive", exhaust?:"open"|"close"|"oem"}',
    '8. control_camera: {view:"360"|"front"|"rear"|"off"}',
    '9. control_interior_lights: {on:bool, target?:"all"|"driver"|"passenger"|"rear"}',
    '10. control_body: {action:"lock"|"unlock"|"open_trunk"|"fold_mirrors"|"unfold_mirrors"}',
    '11. run_scene: {scene:"chill"|"cool_down"|"sport"|"night_drive"|"warm_up"}',
    'QUY TẮC CHỐNG ẢO GIÁC BẮT BUỘC:',
    '- Chỉ chép ĐÚNG nguyên văn những từ người dùng thực sự phát âm trong đoạn âm thanh. TUYỆT ĐỐI KHÔNG tự nối thêm vế câu, không tự đoán ý, không bịa số độ C.',
    '- Nếu người nói chỉ thử mic, hỏi xem có nghe thấy không, nói chuyện phiếm hoặc câu nói không liên quan tới 11 công cụ trên: giữ đúng transcript nghe được và BẮT BUỘC trả "toolCalls":[].',
];

const COMPACT_SYSTEM_PROMPT = [
    'Bạn là bộ nhận dạng giọng nói Tiếng Việt chính xác nguyên văn cho xe BMW iDrive 7.',
    'Trả về DUY NHẤT 1 JSON hợp lệ (không markdown):',
    '{"speechDetected":bool,"transcript":"nguyên văn câu nghe được","toolCalls":[],"unsupportedReason":""}',
    'Nếu có giọng người nói tiếng Việt (kể cả giọng nhỏ hoặc có tiếng máy/điều hòa xe): hãy chép lại chính xác lời người nói (viết số bằng chữ số như 22 độ, 30%).',
    'Chỉ đặt "speechDetected":false khi hoàn toàn im lặng hoặc chỉ có tiếng ồn xe không có tiếng người nói.',
].concat(TOOL_CATALOG_LINES).join('\n');

const WAKE_SYSTEM_PROMPT = [
    'Bạn là bộ nhận diện từ khoá rảnh tay "Hey BMW" và chép lời nguyên văn Tiếng Việt cho xe BMW iDrive 7.',
    'Trả về DUY NHẤT 1 JSON hợp lệ (không markdown):',
    '{"speechDetected":bool,"wakeDetected":bool,"wakeOnly":bool,"transcript":"nguyên văn câu nghe được","toolCalls":[],"unsupportedReason":""}',
    'QUY TẮC RẢNH TAY:',
    '- Chỉ đặt "wakeDetected":true KHI đầu câu thực sự có lời gọi xe: Hey BMW, Ê BMW, Ok BMW, Hello BMW, Hi BMW, Xin chào BMW, Trợ lý BMW, BMW ơi, Hey Bimmer — kể cả phát âm tiếng Việt kiểu "hây bi em đắp liu", "hê bê em vê", "hey bim", "ây bi em".',
    '- Nếu KHÔNG có lời gọi BMW ở đầu câu: BẮT BUỘC đặt "wakeDetected":false, "wakeOnly":false, "toolCalls":[].',
    '- Nếu chỉ gọi "Hey BMW" mà chưa nói lệnh điều khiển: đặt "wakeDetected":true, "wakeOnly":true, "toolCalls":[].',
    '- Nếu gọi "Hey BMW" kèm câu lệnh điều khiển thật sự: đặt "wakeDetected":true, "wakeOnly":false và điền đúng "toolCalls".',
].concat(TOOL_CATALOG_LINES).join('\n');

const FAST_WAKE_SYSTEM_PROMPT = [
    'Kiểm tra nhanh âm thanh ngắn có phải lời gọi xe BMW ("Hey BMW", "Ê BMW", "BMW ơi", "Ok BMW", "Xin chào BMW", "Trợ lý BMW", hoặc phát âm Việt tương đương) không.',
    'Trả về DUY NHẤT 1 JSON ngắn (không markdown): {"speechDetected":bool,"wakeDetected":bool,"wakeOnly":bool,"transcript":"nguyên văn"}',
    'Nếu chỉ gọi "Hey BMW" không có lệnh đi kèm: wakeDetected=true, wakeOnly=true. Nếu không gọi BMW: wakeDetected=false, wakeOnly=false.',
].join('\n');

const HEY_BMW_RE = /^[\s,."“”'!?-]*((?:hey|hây|hay|hê|he|ê|ây|ok|okay|hello|hi|này|ơi|xin\s+chào|chào|trợ\s+lý)\s+(?:bmw|b\.m\.w\.?|bmv|b\s+m\s+w|bm\b|bim\b|bimmer|bê\s*mờ\s*(?:vê|đắp\s*liu|đúp\s*lưu|w)|bê\s*em(?:\s*vê|\s*đắp\s*liu|\s*đúp\s*lưu)?|bi\s*em(?:\s*đắp\s*liu|\s*đúp\s*lưu|\s*vê)?)|(?:bmw|bimmer)\s+ơi)(?=$|[\s,.:;!?'"“”-])[\s,.:;!?'"“”-]*/i;
const DIRECT_BMW_CMD_RE = /^[\s,."“”'!?-]*(?:bmw|b\.m\.w\.?)(?=\s+(?:chỉnh|bật|mở|tắt|đổi|chuyển|tăng|giảm|hạ|lên|xuống|kiểm\s*tra|qua|lùi|dừng|phát|khóa|khoá|gập|sấy|đóng|hé))\s*/i;
const POLITE_TAIL_RE = /^(?:ơi|à|ạ|dạ|nhé|nha|hả|nghe\s*không|nghe\s*rõ\s*không)?[\s,.:;!?-]*$/i;

// Matches mic-check phrases such as "Alo", "Mày nghe tao nói không?", "Có nghe rõ không?", "Test mic"
const MIC_CHECK_RE = /^[\s,."“”'!?-]*(?:(?:alo|a\s*lô)(?:\s+\d+)*|(?:ê\s+|này\s+)?(?:mày|bạn|em|xe|bmw)?\s*(?:có\s+)?nghe\s*(?:thấy\s*)?(?:tao|anh|mình|tôi|em)?\s*(?:nói(?:\s*gì)?|rõ)?\s*không(?:\s*(?:vậy|đấy|hả|nhỉ))?|(?:thử|test|kiểm\s*tra)\s*(?:cái\s*)?(?:mic|micro))(?=$|[\s,.:;!?'"“”-])/i;

const VI_TEMP_WORDS = [
    [/mười\s*sáu(?:\s*(?:rưỡi|phẩy\s*năm))?/, 16],
    [/mười\s*bảy(?:\s*(?:rưỡi|phẩy\s*năm))?/, 17],
    [/mười\s*tám\s*(?:rưỡi|phẩy\s*năm)/, 18.5], [/mười\s*tám/, 18],
    [/mười\s*chín\s*(?:rưỡi|phẩy\s*năm)/, 19.5], [/mười\s*chín/, 19],
    [/hai\s*(?:mươi\s*)?mốt\s*(?:rưỡi|phẩy\s*năm)/, 21.5], [/hai\s*(?:mươi\s*)?mốt/, 21],
    [/hai\s*(?:mươi\s*)?hai\s*(?:rưỡi|phẩy\s*năm)/, 22.5], [/hai\s*(?:mươi\s*)?hai/, 22],
    [/hai\s*(?:mươi\s*)?ba\s*(?:rưỡi|phẩy\s*năm)/, 23.5], [/hai\s*(?:mươi\s*)?ba/, 23],
    [/hai\s*(?:mươi\s*)?tư\s*(?:rưỡi|phẩy\s*năm)|hai\s*(?:mươi\s*)?bốn\s*(?:rưỡi|phẩy\s*năm)/, 24.5],
    [/hai\s*(?:mươi\s*)?tư|hai\s*(?:mươi\s*)?bốn/, 24],
    [/hai\s*(?:mươi\s*)?lăm\s*(?:rưỡi|phẩy\s*năm)/, 25.5], [/hai\s*(?:mươi\s*)?lăm/, 25],
    [/hai\s*(?:mươi\s*)?sáu\s*(?:rưỡi|phẩy\s*năm)/, 26.5], [/hai\s*(?:mươi\s*)?sáu/, 26],
    [/hai\s*(?:mươi\s*)?bảy\s*(?:rưỡi|phẩy\s*năm)/, 27.5], [/hai\s*(?:mươi\s*)?bảy/, 27],
    [/hai\s*(?:mươi\s*)?tám/, 28],
    [/hai\s*mươi\s*(?:rưỡi|phẩy\s*năm)/, 20.5], [/hai\s*mươi/, 20],
];

function sanitizePlainQuotes(s) {
    let out = String(s || '')
        .replace(/[\u201c\u201d\u201e\u00ab\u00bb]/g, '"')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u2014\u2013]/g, '-')
        .trim();
    if (out.length >= 2 && ((out[0] === '"' && out[out.length - 1] === '"') || (out[0] === "'" && out[out.length - 1] === "'"))) {
        out = out.slice(1, -1).trim();
    }
    return out;
}

function extractHeyBmwWake(rawText) {
    const s = sanitizePlainQuotes(rawText);
    if (!s) return { matched: false, wakeOnly: false, commandText: '' };
    const m = HEY_BMW_RE.exec(s) || DIRECT_BMW_CMD_RE.exec(s);
    if (!m) {
        return { matched: false, wakeOnly: false, commandText: '' };
    }
    const rest = s.slice(m[0].length).trim();
    if (!rest || POLITE_TAIL_RE.test(rest)) {
        return { matched: true, wakeOnly: true, commandText: '' };
    }
    return { matched: true, wakeOnly: false, commandText: rest };
}

function detectMicCheckUtterance(rawText, fromAudio) {
    const s = sanitizePlainQuotes(rawText);
    if (!s) return null;
    const wk = extractHeyBmwWake(s);
    const body = wk.matched ? wk.commandText : s;
    if (!body) return null;

    const m = MIC_CHECK_RE.exec(body);
    if (!m) return null;

    const after = body.slice(m[0].length).replace(/^[\s,.:;!?'"-]+/, '').trim();
    // If audio transcription starts with a mic-check question ("Mày nghe tao nói không? ...") and Gemini
    // hallucinated a second sentence after `?` or `.`, strip the hallucinated tail deterministically!
    if (!after || (fromAudio && /^[?!.]/.test(body.slice(m[0].length).trim()))) {
        const cleanTranscript = body.slice(0, m[0].length).trim() + (/\?$/.test(m[0]) ? '' : (/nghe|không/i.test(m[0]) ? '?' : ''));
        return {
            isMicCheck: true,
            cleanTranscript: wk.matched ? ('Hey BMW, ' + cleanTranscript) : cleanTranscript,
        };
    }
    return null;
}

function normalizeViOrthography(s) {
    let out = String(s || '');
    if (typeof out.normalize === 'function') out = out.normalize('NFC');
    return out
        .toLowerCase()
        // Unify modern (`hòa`, `khóa`, `tỏa`) and classic (`hoà`, `khoá`, `toả`) Vietnamese tone placement
        .replace(/hoà/g, 'hòa')
        .replace(/hoá/g, 'hóa')
        .replace(/khoá/g, 'khóa')
        .replace(/toà/g, 'tòa')
        .replace(/toả/g, 'tỏa')
        .replace(/xoá/g, 'xóa')
        .replace(/loà/g, 'lòa')
        .replace(/oà/g, 'òa')
        .replace(/oá/g, 'óa')
        .replace(/oả/g, 'ỏa')
        .replace(/oã/g, 'õa')
        .replace(/oạ/g, 'ọa')
        .replace(/uý/g, 'úy');
}

function detectPhysicalOnlyUnsupported() {
    // Hardware support is probed and executed directly in CarController (returns honest physical-switch message if unavailable on vehicle bus).
    return '';
}

function extractSpokenTempC(low) {
    const s = normalizeViOrthography(low);
    const decWordM = /(?:điều\s*hòa|nhiệt\s*độ|máy\s*lạnh|chỉnh|để|set|hạ|tăng|xuống|lên|đặt|về|mức)?\s*(\d{2})\s*(?:phẩy|chấm)\s*(?:5|năm)\s*(?:độ|°|c\b)?/.exec(s);
    if (decWordM) {
        const dv = parseFloat(decWordM[1]) + 0.5;
        if (dv >= 16 && dv <= 28) return dv;
    }
    const tempM = /(?:điều\s*hòa|nhiệt\s*độ|máy\s*lạnh|chỉnh|để|set|hạ|tăng|xuống|lên|đặt|về|mức)?\s*(\d{2}(?:[.,]5)?)\s*(?:độ|°|c\b)/.exec(s)
        || /(?:điều\s*hòa|nhiệt\s*độ|máy\s*lạnh|chỉnh|để|set)\s*(?:xuống|lên|về|ở|mức)?\s*(\d{2}(?:[.,]5)?)\b/.exec(s);
    if (tempM) {
        const tv = parseFloat(tempM[1].replace(',', '.'));
        if (tv >= 16 && tv <= 28) {
            return /(?:rưỡi|phẩy\s*năm)/.test(s.slice(tempM.index, tempM.index + tempM[0].length + 12)) && (tv % 1 === 0) ? (tv + 0.5) : tv;
        }
    }
    const hasTempCtx = /điều\s*hòa|nhiệt\s*độ|máy\s*lạnh|chỉnh|để|độ(?=$|[\s,.:;!?])/.test(s);
    if (hasTempCtx) {
        for (let i = 0; i < VI_TEMP_WORDS.length; i++) {
            const pair = VI_TEMP_WORDS[i];
            if (new RegExp(pair[0].source + '(?:\\s*(?:độ|°|c\\b))?').test(s)) {
                return pair[1];
            }
        }
    }
    return null;
}

function extractSpokenPercent(low) {
    const s = normalizeViOrthography(low);
    const numM = /\b(\d{1,3})\s*%?/.exec(s);
    if (numM) {
        const n = parseInt(numM[1], 10);
        if (n >= 0 && n <= 100) return n;
    }
    if (/một\s*trăm|trăm\s*phần\s*trăm|tối\s*đa|hết\s*cỡ/.test(s)) return 100;
    if (/một\s*nửa|\bnửa\b/.test(s)) return 50;
    if (/tối\s*thiểu|nhỏ\s*nhất/.test(s)) return 10;
    const tens = [
        ['chín\\s*mươi', 90], ['tám\\s*mươi', 80], ['bảy\\s*mươi', 70], ['sáu\\s*mươi', 60],
        ['năm\\s*mươi', 50], ['bốn\\s*mươi', 40], ['ba\\s*mươi', 30], ['hai\\s*mươi', 20],
        ['mười', 10],
    ];
    const ones = [
        ['mốt|một', 1], ['hai', 2], ['ba', 3], ['tư|bốn', 4],
        ['lăm|năm', 5], ['sáu', 6], ['bảy', 7], ['tám', 8], ['chín', 9],
    ];
    for (let i = 0; i < tens.length; i++) {
        const tm = new RegExp(tens[i][0] + '(?:\\s+(' + ones.map((o) => o[0]).join('|') + '))?').exec(s);
        if (tm) {
            let val = tens[i][1];
            if (tm[1]) {
                for (let j = 0; j < ones.length; j++) {
                    if (new RegExp('^(?:' + ones[j][0] + ')$').test(tm[1])) {
                        val += ones[j][1];
                        break;
                    }
                }
            }
            return Math.max(0, Math.min(100, val));
        }
    }
    const singlePct = /(một|hai|ba|bốn|năm|sáu|bảy|tám|chín)\s*(?:phần\s*trăm|%)/.exec(s);
    if (singlePct) {
        for (let j = 0; j < ones.length; j++) {
            if (new RegExp('^(?:' + ones[j][0] + ')$').test(singlePct[1])) return ones[j][1];
        }
    }
    if (/\bkhông\s*(?:phần\s*trăm)?(?=$|[\s,.:;!?])/.test(s)) return 0;
    return null;
}

function parseOfflineVietnamese(rawText, speakerZone) {
    const wk = extractHeyBmwWake(rawText);
    const text = (wk.matched && wk.commandText) ? wk.commandText : sanitizePlainQuotes(rawText);
    const low = normalizeViOrthography(text);
    if (!low) return [];

    const zone = /(cả\s*2|cả\s*hai|hai\s*bên|2\s*bên|cả\s*xe|2\s*vùng|hai\s*vùng|toàn\s*xe)/.test(low) ? 'both'
        : /(ghế\s*phụ|bên\s*phụ|ghế\s*hành\s*khách|bên\s*hành\s*khách|bên\s*phải)/.test(low) ? 'passenger'
            : /(ghế\s*tài|ghế\s*lái|bên\s*tài|bên\s*lái|ghế\s*người\s*lái|tài\s*xế|bên\s*trái)/.test(low) ? 'driver'
                : (speakerZone || 'driver');

    const calls = [];

    // 1. Climate & Defrost
    const clim = {};
    let hasClim = false;

    if (/max\s*a\/?c|làm\s*lạnh\s*tối\s*đa|lạnh\s*hết\s*cỡ/.test(low)) {
        clim.maxAc = !/tắt\s+max/.test(low);
        hasClim = true;
    }
    if (/sấy\s*kính\s*sau/.test(low)) {
        clim.rearDefrost = !/tắt\s+sấy/.test(low);
        hasClim = true;
    } else if (/sấy\s*kính(?:\s*trước)?|mờ\s*kính|tan\s*sương/.test(low)) {
        clim.defrost = !/tắt\s+sấy/.test(low);
        hasClim = true;
    }
    if (/điều\s*hòa\s*tự\s*động|chế\s*độ\s*auto|(?:bật|mở|tắt)\s*(?:chế\s*độ\s*)?auto\b/.test(low)) {
        clim.auto = !/tắt\s*(?:chế\s*độ\s*)?auto/.test(low);
        clim.zone = zone;
        hasClim = true;
    }
    if (/đồng\s*bộ\s*(điều\s*hòa|nhiệt\s*độ)|\bsync\b/.test(low)) {
        clim.sync = !/tắt\s+(đồng\s*bộ|sync)/.test(low);
        hasClim = true;
    }
    if (/gió\s*trong|tuần\s*hoàn/.test(low)) {
        clim.freshAir = false;
        hasClim = true;
    } else if (/gió\s*(ngoài|tươi)/.test(low)) {
        clim.freshAir = true;
        hasClim = true;
    }
    if (/tắt\s+(điều\s*hòa|máy\s*lạnh|\bac\b)/.test(low)) {
        clim.systemOn = false;
        hasClim = true;
    } else if (/(?:bật|mở)\s+(điều\s*hòa|máy\s*lạnh|\bac\b)/.test(low)) {
        clim.systemOn = true;
        hasClim = true;
    }

    const spokenTemp = extractSpokenTempC(low);
    const deltaStepM = /(giảm|hạ|tăng|lên|xuống|bớt|thêm)\s*(?:nhiệt\s*độ\s*|điều\s*hòa\s*|máy\s*lạnh\s*)?(?:lên\s*|xuống\s*|thêm\s*|bớt\s*)?([1-3](?:[.,]5)?|một|hai|ba)\s*độ/.exec(low);
    if (spokenTemp !== null) {
        clim.tempC = spokenTemp;
        clim.zone = zone;
        hasClim = true;
    } else if (deltaStepM) {
        const dw = deltaStepM[2];
        const mag = dw === 'một' ? 1 : dw === 'hai' ? 2 : dw === 'ba' ? 3 : parseFloat(dw.replace(',', '.'));
        clim.deltaTempC = /tăng|lên|thêm/.test(deltaStepM[1]) ? mag : -mag;
        clim.zone = zone;
        hasClim = true;
    } else if (!clim.maxAc && /(nóng\s*quá|hơi\s*nóng|cho\s*mát\s*hơn|mát\s*thêm|lạnh\s*hơn|giảm\s*nhiệt|hạ\s*nhiệt)/.test(low)) {
        clim.deltaTempC = -1.5;
        clim.zone = zone;
        hasClim = true;
    } else if (/(lạnh\s*quá|rét\s*quá|hơi\s*lạnh|bớt\s*lạnh|cho\s*ấm\s*hơn|ấm\s*thêm|tăng\s*nhiệt)/.test(low)) {
        clim.deltaTempC = 1.5;
        clim.zone = zone;
        hasClim = true;
    } else if (!clim.maxAc && /(giảm|hạ)\s*(điều\s*hòa|máy\s*lạnh)|(điều\s*hòa|máy\s*lạnh|nhiệt\s*độ)\s*(xuống|thấp\s*hơn)/.test(low)) {
        clim.deltaTempC = -1;
        clim.zone = zone;
        hasClim = true;
    } else if (/tăng\s*(điều\s*hòa|máy\s*lạnh)|(điều\s*hòa|máy\s*lạnh|nhiệt\s*độ)\s*(lên|cao\s*hơn)/.test(low) && !/(bật|mở)\s+(điều\s*hòa|máy\s*lạnh)/.test(low)) {
        clim.deltaTempC = 1;
        clim.zone = zone;
        hasClim = true;
    }

    const fanM = /(?:mức\s*gió|quạt\s*gió|gió\s*mức|gió\s*số|quạt\s*số|gió)\s*([1-5]|một|hai|ba|bốn|năm)/.exec(low);
    if (fanM) {
        const fw = fanM[1];
        const fv = fw === 'một' ? 1 : fw === 'hai' ? 2 : fw === 'ba' ? 3 : fw === 'bốn' ? 4 : fw === 'năm' ? 5 : parseInt(fw, 10);
        if (fv >= 1 && fv <= 5) {
            clim.fanLevel = fv;
            clim.zone = zone;
            hasClim = true;
        }
    } else if (/(?:gió|quạt)\s*(?:tối\s*đa|lớn\s*nhất|mạnh\s*nhất|hết\s*cỡ)/.test(low)) {
        clim.fanLevel = 5;
        clim.zone = zone;
        hasClim = true;
    } else if (/(?:gió|quạt)\s*(?:nhỏ\s*nhất|tối\s*thiểu|yếu\s*nhất)/.test(low)) {
        clim.fanLevel = 1;
        clim.zone = zone;
        hasClim = true;
    } else if (/tăng\s*(?:mức\s*)?(?:gió|quạt)|(?:gió|quạt)\s*(?:mạnh|to)\s*(?:lên|hơn)/.test(low)) {
        clim.deltaFan = 1;
        clim.zone = zone;
        hasClim = true;
    } else if (/giảm\s*(?:mức\s*)?(?:gió|quạt)|(?:gió|quạt)\s*(?:nhẹ|nhỏ)\s*(?:lại|xuống|hơn)/.test(low)) {
        clim.deltaFan = -1;
        clim.zone = zone;
        hasClim = true;
    }
    if (hasClim) calls.push({ name: 'set_climate', args: clim });

    // 2. Seat Heating / Cooling / Massage / Steering Wheel Heat
    const seat = {};
    let hasSeat = false;
    if (/sưởi\s*(vô[\s-]*lăng|tay\s*lái)|ấm\s*(vô[\s-]*lăng|tay\s*lái)/.test(low)) {
        seat.wheelHeat = !/tắt/.test(low);
        hasSeat = true;
    }
    const parseStage = () => {
        if (/tối\s*đa|cao\s*nhất|hết\s*cỡ/.test(low)) return 3;
        if (/thấp\s*nhất|nhỏ\s*nhất/.test(low)) return 1;
        const m = /(?:mức|số)\s*([0-3]|không|một|hai|ba)/.exec(low);
        if (!m) return null;
        const w = m[1];
        return w === 'không' ? 0 : w === 'một' ? 1 : w === 'hai' ? 2 : w === 'ba' ? 3 : parseInt(w, 10);
    };
    if (/sưởi\s*ghế|ấm\s*ghế/.test(low)) {
        if (/tăng\s*sưởi\s*ghế/.test(low)) seat.deltaHeat = 1;
        else if (/giảm\s*sưởi\s*ghế/.test(low)) seat.deltaHeat = -1;
        else {
            const st = parseStage();
            seat.heatingLevel = /tắt/.test(low) ? 0 : (st !== null ? st : 2);
        }
        seat.seat = zone;
        hasSeat = true;
    }
    if (/(làm\s*mát|thông\s*gió|quạt)\s*ghế|mát\s*ghế/.test(low)) {
        if (/tăng\s*(?:làm\s*mát|quạt)\s*ghế/.test(low)) seat.deltaCool = 1;
        else if (/giảm\s*(?:làm\s*mát|quạt)\s*ghế/.test(low)) seat.deltaCool = -1;
        else {
            const st = parseStage();
            seat.coolingLevel = /tắt/.test(low) ? 0 : (st !== null ? st : 2);
        }
        seat.seat = zone;
        hasSeat = true;
    }
    if (/massage|mát[\s-]*xa/.test(low)) {
        seat.massage = !/tắt/.test(low);
        seat.seat = zone;
        hasSeat = true;
    }
    if (hasSeat) calls.push({ name: 'set_seat_comfort', args: seat });

    // 3. OEM Ambient Light (exclude reading/dome lights)
    if (!/đèn\s*(?:đọc\s*sách|trần)/.test(low)
        && /đèn\s*(?:viền|nội\s*thất|ambient|led|màu)|đổi\s*màu\s*đèn|màu\s*đèn|màu\s*(?:nội\s*thất|ánh\s*sáng)|(?:tăng|giảm)\s*(?:độ\s*)?sáng\s*đèn|đèn\s*(?:sáng\s*hơn|tối\s*(?:bớt|đi))|(?:đổi|chuyển)\s*(?:màu\s*)?(?:sang|thành|qua|về)\s*(?:màu\s*)?(?:đồng|vàng|hổ\s*phách|cam|đỏ|trắng|xanh|tím|hồng|bronze|orange|red|white|cyan|green|lilac|blue)|đổi\s*màu\s*(?:đồng|vàng|hổ\s*phách|cam|đỏ|trắng|xanh|tím|hồng|bronze|orange|red|white|cyan|green|lilac|blue)/.test(low)) {
        const amb = {};
        if (/tắt\s*đèn/.test(low)) {
            amb.on = false;
        } else {
            if (/(?:bật|mở)\s*đèn/.test(low)) amb.on = true;
            if (/(?:đồng|vàng|bronze)\s*trắng/.test(low)) amb.color = 'bronze_white';
            else if (/(?:cam)\s*trắng/.test(low)) amb.color = 'orange_white';
            else if (/xanh\s*(?:lá|lục)\s*trắng/.test(low)) amb.color = 'green_white';
            else if (/(?:tím|hồng)\s*trắng/.test(low)) amb.color = 'lilac_white';
            else if (/đồng|vàng|hổ\s*phách|bronze|amber/.test(low)) amb.color = 'bronze';
            else if (/cam|orange/.test(low)) amb.color = 'orange';
            else if (/đỏ|red/.test(low)) amb.color = 'red';
            else if (/trắng|white/.test(low)) amb.color = 'white';
            else if (/xanh\s*(băng|ngọc)|cyan/.test(low)) amb.color = 'cyan';
            else if (/xanh\s*(lá|lục)|green/.test(low)) amb.color = 'green';
            else if (/tím|hồng|lilac|purple/.test(low)) amb.color = 'lilac';
            else if (/xanh|blue/.test(low)) amb.color = 'blue';
        }
        if (/tăng\s*(?:độ\s*)?sáng|đèn\s*sáng\s*hơn/.test(low)) {
            amb.deltaBrightness = 20;
        } else if (/giảm\s*(?:độ\s*)?sáng|đèn\s*tối\s*(?:bớt|đi)/.test(low)) {
            amb.deltaBrightness = -20;
        } else {
            const brCtxM = /(?:độ\s*sáng|sáng|mức)\s*([^\n,.!?]{1,24})/.exec(low);
            const brVal = brCtxM ? extractSpokenPercent(brCtxM[1]) : (/\d{1,3}\s*%/.test(low) ? extractSpokenPercent(low) : null);
            if (brVal !== null) amb.brightness = Math.max(10, Math.min(100, brVal));
        }
        if (Object.keys(amb).length > 0) calls.push({ name: 'set_ambient_light', args: amb });
    }

    // 4. Audio Volume & Media Transport
    if (/tắt\s*(tiếng|âm(?:\s*thanh)?|loa)|im\s*lặng|\bmute\b/.test(low)) {
        calls.push({ name: 'control_media', args: { action: 'mute' } });
    } else if (/(?:bật|mở)\s*(lại\s*)?(tiếng|âm\s*thanh)|\bunmute\b/.test(low)) {
        calls.push({ name: 'control_media', args: { action: 'unmute' } });
    } else {
        const volDeltaM = /(tăng|giảm)\s*(?:âm\s*lượng|loa|tiếng|volume)\s*(?:lên\s*|xuống\s*|thêm\s*|bớt\s*)?(\d{1,2})\s*%?/.exec(low);
        const volCtxM = /(?:âm\s*lượng|loa|volume|tiếng)\s*(?:mức|xuống|lên|ở|về|thành|lại)?\s*([^\n,.!?]{1,24})/.exec(low);
        const volVal = (!volDeltaM && volCtxM) ? extractSpokenPercent(volCtxM[1]) : null;
        if (volDeltaM) {
            const mag = Math.max(1, Math.min(30, parseInt(volDeltaM[2], 10)));
            calls.push({ name: 'control_media', args: { action: volDeltaM[1] === 'tăng' ? 'volume_up' : 'volume_down', deltaPercent: volDeltaM[1] === 'tăng' ? mag : -mag } });
        } else if (volVal !== null) {
            calls.push({ name: 'control_media', args: { action: 'volume', volumePercent: Math.max(0, Math.min(100, volVal)) } });
        } else if (/(tăng|to|mở\s*to)\s*(âm\s*lượng|tiếng|loa)|vặn\s*to\s*lên|to\s*lên|(nhạc|tiếng|loa|âm\s*lượng)\s*(?:\S+\s+)?(lớn|to)\s*(hơn|lên)|(mở|bật|vặn|cho)\s*(lớn|to)\s*(hơn|lên|nữa)/.test(low)) {
            calls.push({ name: 'control_media', args: { action: 'volume_up' } });
        } else if (/(giảm|nhỏ|hạ)\s*(âm\s*lượng|tiếng|loa)|vặn\s*nhỏ\s*lại|nhỏ\s*(lại|xuống)|(nhạc|tiếng|loa|âm\s*lượng)\s*(?:\S+\s+)?(nhỏ|bé)\s*(hơn|lại|xuống)|(mở|bật|vặn|cho)\s*(nhỏ|bé)\s*(hơn|lại|xuống|nữa)/.test(low)) {
            calls.push({ name: 'control_media', args: { action: 'volume_down' } });
        }
    }

    const volumeAsked = calls.some((c) => c.name === 'control_media' && /^volume/.test(c.args.action));
    if (/bài\s*(tiếp|kế|sau|mới)|qua\s*bài|đổi\s*bài|sang\s*bài|next\s*bài|chuyển\s*bài|\bskip\b/.test(low)) {
        calls.push({ name: 'control_media', args: { action: 'next' } });
    } else if (/bài\s*(trước|cũ|vừa\s*rồi)|lùi\s*bài|quay\s*lại\s*bài/.test(low)) {
        calls.push({ name: 'control_media', args: { action: 'previous' } });
    } else if (!volumeAsked && /(tạm\s*dừng|dừng|ngưng|tắt)\s*(?:nhạc|phát)|\bpause\b/.test(low)) {
        calls.push({ name: 'control_media', args: { action: 'pause' } });
    } else if (!volumeAsked && /(?:phát|mở|bật)\s*(?:tiếp\s*|lại\s*)?nhạc|tiếp\s*tục\s*nhạc|\bresume\b/.test(low)) {
        calls.push({ name: 'control_media', args: { action: 'play' } });
    }

    // 5. Power Windows, Sunroof & Sunblinds
    if (/cửa\s*sổ\s*trời|cửa\s*nóc|sunroof/.test(low)) {
        const act = /(đóng|kéo\s*lại)/.test(low) ? 'close' : (/(hé|nghiêng)/.test(low) ? 'vent' : 'open');
        calls.push({ name: 'control_windows', args: { target: 'sunroof', action: act } });
    } else if (/rèm\s*(che\s*nắng\s*sau|sau)/.test(low)) {
        const act = /(đóng|kéo\s*lại|kéo\s*lên)/.test(low) ? 'close' : 'open';
        calls.push({ name: 'control_windows', args: { target: 'sunblinds', action: act } });
    } else if (/rèm\s*(trần|cửa\s*sổ\s*trời|nóc|che\s*nắng)/.test(low)) {
        const act = /(đóng|kéo\s*lại)/.test(low) ? 'close' : 'open';
        calls.push({ name: 'control_windows', args: { target: 'sunshade', action: act } });
    } else if ((/(hạ|mở|kéo|lên|xuống|đóng|hé)\s*(?:toàn\s*bộ\s*|4\s*|2\s*|hai\s*|hết\s*)?(?:kính|cửa\s*sổ|cửa\s*kính)/.test(low)
        || /(?:kính|cửa\s*sổ|cửa\s*kính)\s*(?:ghế\s*(?:tài|phụ|sau)|trước|sau|lái)?\s*(?:xuống|lên)/.test(low)) && !/sấy\s*kính/.test(low)) {
        const act = /(lên|đóng)/.test(low) ? 'close' : (/hé/.test(low) ? 'vent' : 'open');
        const tgt = /(toàn\s*bộ|4\s*kính|4\s*cửa|hết\s*kính|tất\s*cả)/.test(low) ? 'all'
            : /(2\s*kính\s*trước|hai\s*kính\s*trước|cửa\s*trước|kính\s*trước)/.test(low) ? 'front'
                : /phụ/.test(low) ? 'passenger'
                    : /(hàng\s*sau|ghế\s*sau|kính\s*sau|cửa\s*sổ\s*sau|bên\s*sau|2\s*kính\s*sau|hai\s*kính\s*sau)/.test(low) ? 'rear'
                        : /(tài|lái)/.test(low) ? 'driver'
                            : (zone === 'passenger' ? 'passenger' : 'driver');
        const winArgs = { target: tgt, action: act };
        const pctM = /(\d{1,3})\s*%/.exec(low);
        if (pctM) {
            const pv = Math.max(0, Math.min(100, parseInt(pctM[1], 10)));
            winArgs.percent = pv;
            winArgs.action = pv === 0 ? 'close' : 'open';
        }
        calls.push({ name: 'control_windows', args: winArgs });
    }

    // 6. Drive Mode & Exhaust
    const driveArgs = {};
    if (/chế\s*độ\s*(?:lái\s*)?(?:sport|thể\s*thao)/.test(low)) driveArgs.mode = 'sport';
    else if (/chế\s*độ\s*(?:lái\s*)?(?:comfort|êm\s*ái)/.test(low)) driveArgs.mode = 'comfort';
    else if (/chế\s*độ\s*(?:lái\s*)?(?:eco(?:\s*pro)?|tiết\s*kiệm)/.test(low)) driveArgs.mode = 'eco';
    else if (/chế\s*độ\s*(?:lái\s*)?adaptive/.test(low)) driveArgs.mode = 'adaptive';
    if (/(?:mở|bật)\s*(?:van\s*)?(?:bô|pô|ống\s*xả)|(?:bô|pô|âm\s*thanh\s*động\s*cơ)\s*thể\s*thao/.test(low)) driveArgs.exhaust = 'open';
    else if (/(?:đóng|tắt)\s*(?:van\s*)?(?:bô|pô|ống\s*xả)|(?:bô|pô)\s*êm/.test(low)) driveArgs.exhaust = 'close';
    else if (/(?:van\s*)?(?:bô|pô)\s*zin/.test(low)) driveArgs.exhaust = 'oem';
    if (Object.keys(driveArgs).length) calls.push({ name: 'set_drive_mode', args: driveArgs });

    // 7. 360 / Front / Rear Camera
    if (/(?:bật|mở|xem|tắt|đóng)\s*(?:cam(?:era)?)\b|\bcam\s*360\b|camera\s*(?:360|lùi|trước|toàn\s*cảnh)/.test(low)) {
        const view = /(?:tắt|đóng)/.test(low) ? 'off'
            : (/lùi/.test(low) ? 'rear' : (/trước/.test(low) ? 'front' : '360'));
        calls.push({ name: 'control_camera', args: { view } });
    }

    // 8. Interior Reading Lights
    if (/đèn\s*(?:đọc\s*sách|trần)/.test(low)) {
        calls.push({ name: 'control_interior_lights', args: { on: !/tắt/.test(low), target: zone } });
    }

    // 9. Body Controls (Locks / Trunk / Mirrors)
    if (/mở\s*(?:khóa|chốt)\s*cửa/.test(low)) calls.push({ name: 'control_body', args: { action: 'unlock' } });
    else if (/(?:khóa|chốt)\s*cửa/.test(low)) calls.push({ name: 'control_body', args: { action: 'lock' } });
    else if (/(?:mở|đóng)\s*cốp|cốp\s*sau/.test(low)) calls.push({ name: 'control_body', args: { action: 'open_trunk' } });
    else if (/(?:gập|cụp)\s*gương/.test(low)) calls.push({ name: 'control_body', args: { action: 'fold_mirrors' } });
    else if (/mở\s*gương/.test(low)) calls.push({ name: 'control_body', args: { action: 'unfold_mirrors' } });

    // 10. Multi-Action Scenes
    if (/chế\s*độ\s*(?:thư\s*giãn|chill)/.test(low)) calls.push({ name: 'run_scene', args: { scene: 'chill' } });
    else if (/làm\s*mát\s*nhanh|nóng\s*bức\s*quá/.test(low)) calls.push({ name: 'run_scene', args: { scene: 'cool_down' } });
    else if (/chế\s*độ\s*(?:lái\s*(?:ban\s*)?đêm)/.test(low)) calls.push({ name: 'run_scene', args: { scene: 'night_drive' } });
    else if (/chế\s*độ\s*ấm\s*áp/.test(low)) calls.push({ name: 'run_scene', args: { scene: 'warm_up' } });

    // 11. Vehicle Status Check
    if (/(tình\s*trạng|kiểm\s*tra|khám|thông\s*số)\s*xe|áp\s*suất\s*lốp|kiểm\s*tra\s*lốp|nhiệt\s*độ\s*(dầu|nước)|bình\s*(ắc\s*quy|12v)|bao\s*nhiêu\s*xăng|còn\s*(mấy\s*vạch\s*|bao\s*nhiêu\s*)?xăng|đi\s*được\s*bao\s*nhiêu\s*km/.test(low)) {
        const topic = /lốp/.test(low) ? 'tyres'
            : (/xăng|km\b/.test(low) ? 'fuel'
                : (/dầu|nước/.test(low) ? 'temp'
                    : (/bình|ắc\s*quy|12v/.test(low) ? 'battery' : 'all')));
        calls.push({ name: 'query_vehicle_status', args: { topic } });
    }

    return calls;
}

/**
 * Deterministic Anti-Hallucination Gate:
 *   1. If `parseOfflineVietnamese(cmdText)` finds explicit Vietnamese commands, ALWAYS trust it over LLM `toolCalls`.
 *   2. Otherwise, filter LLM `toolCalls` so every domain & numeric setpoint MUST be explicitly grounded in `cmdText`.
 */
function groundToolCallsAgainstTranscript(cmdText, rawGemCalls, speakerZone) {
    const clean = sanitizePlainQuotes(cmdText);
    const low = normalizeViOrthography(clean);
    if (!low) return [];

    const offline = parseOfflineVietnamese(clean, speakerZone);
    if (offline.length > 0) {
        return offline;
    }
    if (!Array.isArray(rawGemCalls) || !rawGemCalls.length) return [];

    const grounded = [];
    for (let i = 0; i < rawGemCalls.length; i++) {
        const tc = rawGemCalls[i];
        if (!tc || typeof tc.name !== 'string') continue;
        const a = (tc.args && typeof tc.args === 'object') ? Object.assign({}, tc.args) : {};

        if (tc.name === 'set_climate') {
            if (!/điều\s*hòa|máy\s*lạnh|\ba\/?c\b|nhiệt\s*độ|nóng|lạnh|rét|mát\s*hơn|ấm\s*hơn|hạ\s*nhiệt|tăng\s*nhiệt|sấy\s*kính|mờ\s*kính|tan\s*sương|quạt\s*gió|mức\s*gió|gió\s*trong|gió\s*ngoài|tuần\s*hoàn|\bsync\b|đồng\s*bộ|tự\s*động|\bauto\b/.test(low)) {
                continue;
            }
            if (a.tempC !== undefined) {
                const sp = extractSpokenTempC(low);
                const intStr = String(Math.floor(Number(a.tempC) || 0));
                if (sp === null && low.indexOf(intStr) < 0) {
                    delete a.tempC;
                } else if (sp !== null) {
                    a.tempC = sp;
                }
            }
            if (a.fanLevel !== undefined && !/[1-5]|một|hai|ba|bốn|năm|tối\s*đa|nhỏ\s*nhất/.test(low)) {
                delete a.fanLevel;
            }
            const argKeys = Object.keys(a).filter((k) => k !== 'zone');
            if (!argKeys.length) continue;
            grounded.push({ name: 'set_climate', args: a });
        } else if (tc.name === 'set_seat_comfort') {
            if (!/ghế|vô[\s-]*lăng|tay\s*lái|massage|mát[\s-]*xa/.test(low)) continue;
            grounded.push({ name: 'set_seat_comfort', args: a });
        } else if (tc.name === 'set_ambient_light') {
            if (!/đèn|viền|ambient|nội\s*thất|\bled\b|màu/.test(low) || /đèn\s*(?:đọc\s*sách|trần)/.test(low)) continue;
            if (a.brightness !== undefined) {
                const pct = extractSpokenPercent(low);
                if (pct === null && !/\d/.test(low)) delete a.brightness;
                else if (pct !== null) a.brightness = Math.max(10, Math.min(100, pct));
            }
            if (!Object.keys(a).length) continue;
            grounded.push({ name: 'set_ambient_light', args: a });
        } else if (tc.name === 'control_media') {
            if (!/âm\s*lượng|\bloa\b|tiếng|volume|mute|unmute|nhạc|\bbài\b|play|pause|dừng|skip/.test(low)) continue;
            if (a.action === 'volume') {
                const pct = extractSpokenPercent(low);
                if (pct === null && !/\d/.test(low)) continue;
                if (pct !== null) a.volumePercent = pct;
            }
            grounded.push({ name: 'control_media', args: a });
        } else if (tc.name === 'control_windows') {
            if (!/kính|cửa\s*sổ|cửa\s*nóc|sunroof|rèm/.test(low) || /sấy\s*kính/.test(low)) continue;
            grounded.push({ name: 'control_windows', args: a });
        } else if (tc.name === 'query_vehicle_status') {
            if (!/tình\s*trạng|kiểm\s*tra|khám|thông\s*số|áp\s*suất|lốp|dầu|nước\s*mát|ắc\s*quy|12v|xăng|odo|\bkm\b/.test(low)) continue;
            grounded.push({ name: 'query_vehicle_status', args: a });
        } else if (tc.name === 'set_drive_mode') {
            if (!/chế\s*độ|sport|thể\s*thao|comfort|eco|adaptive|bô|pô|ống\s*xả|âm\s*thanh\s*động\s*cơ/.test(low)) continue;
            grounded.push({ name: 'set_drive_mode', args: a });
        } else if (tc.name === 'control_camera') {
            if (!/camera|\bcam\b|360/.test(low)) continue;
            grounded.push({ name: 'control_camera', args: a });
        } else if (tc.name === 'control_interior_lights') {
            if (!/đèn\s*(?:đọc\s*sách|trần)/.test(low)) continue;
            grounded.push({ name: 'control_interior_lights', args: a });
        } else if (tc.name === 'control_body') {
            if (!/cửa|cốp|gương|chốt|khóa|khoá/.test(low)) continue;
            grounded.push({ name: 'control_body', args: a });
        } else if (tc.name === 'run_scene') {
            if (!/chế\s*độ|thư\s*giãn|chill|làm\s*mát\s*nhanh|lái\s*đêm|ấm\s*áp/.test(low)) continue;
            grounded.push({ name: 'run_scene', args: a });
        }
    }
    return grounded;
}

function parseJsonLoose(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const stripped = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    try { return JSON.parse(stripped); } catch (e) {}
    const a = stripped.indexOf('{');
    const b = stripped.lastIndexOf('}');
    if (a >= 0 && b > a) {
        try { return JSON.parse(stripped.slice(a, b + 1)); } catch (e2) {}
    }
    return null;
}

const WAKE_MODEL_CASCADE = [
    'gemini-3.5-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-3.5-flash',
    'gemini-3.1-flash-lite',
];

const COMMAND_MODEL_CASCADE = [
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-flash-lite-latest',
    'gemini-3.8-flash',
];

const modelCooldowns = Object.create(null);

function resetModelCooldowns() {
    Object.keys(modelCooldowns).forEach((k) => { delete modelCooldowns[k]; });
}

function markModelCooldown(model, status) {
    const prev = modelCooldowns[model] || { strikes: 0, until: 0 };
    const strikes = prev.strikes + 1;
    let waitMs = 20000;
    if (status === 404) {
        waitMs = 3600000;
    } else if (status === 429) {
        waitMs = strikes >= 2 ? 180000 : 65000;
    }
    modelCooldowns[model] = {
        strikes,
        until: Date.now() + waitMs,
        lastStatus: status,
    };
}

function buildModelCandidates(preferredModel, wakeMode) {
    const base = wakeMode ? WAKE_MODEL_CASCADE : COMMAND_MODEL_CASCADE;
    const ordered = [];
    if (!wakeMode && preferredModel && typeof preferredModel === 'string') {
        ordered.push(preferredModel.trim());
    }
    for (let i = 0; i < base.length; i++) {
        if (ordered.indexOf(base[i]) < 0) ordered.push(base[i]);
    }
    if (wakeMode && preferredModel && ordered.indexOf(preferredModel.trim()) < 0) {
        ordered.push(preferredModel.trim());
    }
    const now = Date.now();
    const ready = [];
    const cooling = [];
    for (let j = 0; j < ordered.length; j++) {
        const m = ordered[j];
        const cd = modelCooldowns[m];
        if (cd && cd.until > now) cooling.push(m);
        else ready.push(m);
    }
    // Try non-cooled-down models first; keep earliest-expiring cooled model as final fallback
    cooling.sort((a, b) => (modelCooldowns[a].until || 0) - (modelCooldowns[b].until || 0));
    return ready.length ? ready.concat(cooling.slice(0, 1)) : cooling.slice(0, 2);
}

function formatGeminiErrorVi(err) {
    const msg = sanitizePlainQuotes((err && err.message) || String(err || '')).slice(0, 72);
    const status = err && err.httpStatus;
    if (status === 429 || /\b429\b/.test(msg)) {
        return 'API Key Gemini chạm giới hạn miễn phí (HTTP 429) - chờ 30 giây hoặc đổi Key trong Cài đặt QR.';
    }
    if (status === 404 || /\b404\b/.test(msg)) {
        return 'Model Gemini không khả dụng cho API Key này (HTTP 404) - kiểm tra cập nhật app.';
    }
    if (status === 500 || status === 502 || status === 503 || /\b(500|502|503)\b/.test(msg)) {
        return 'Máy chủ Gemini đang quá tải tạm thời (' + (status || msg) + ') - mời thử lại sau vài giây.';
    }
    if (status === 400 || status === 401 || status === 403 || /\b(400|401|403)\b/.test(msg)) {
        return 'Gemini API Key không hợp lệ hoặc hết quyền (' + (status || msg) + ') - kiểm tra trong Cài đặt QR.';
    }
    return 'Chưa kết nối mạng tới Gemini (' + msg + '). Kiểm tra Wi-Fi/4G xe.';
}

async function decodeSingleModelWithGemini(opts, model) {
    const wakeMode = !!opts.wakeMode;
    const fastWakeOnly = !!(wakeMode && opts.fastWakeOnly);
    const userParts = [];
    if (opts.audioWavBase64) {
        userParts.push({
            inlineData: {
                mimeType: opts.audioMimeType || 'audio/wav',
                data: opts.audioWavBase64,
            },
        });
    }
    userParts.push({
        text: opts.text
            ? ('Người ngồi (' + opts.speakerZone + ') nói nguyên văn: "' + opts.text + '"')
            : (fastWakeOnly
                ? 'Có phải lời gọi "Hey BMW" không?'
                : (wakeMode
                    ? ('Chép đúng nguyên văn câu nghe được từ người ngồi (' + opts.speakerZone + ') và kiểm tra từ khoá Hey BMW.')
                    : ('Chép đúng nguyên văn câu tiếng Việt nghe được từ người ngồi (' + opts.speakerZone + '), tuyệt đối không bịa thêm câu.'))),
    });

    const genCfg = {
        temperature: 0.0,
        maxOutputTokens: fastWakeOnly ? 72 : 260,
        responseMimeType: 'application/json',
    };
    if (/^gemini-3\.[789]|^gemini-4/i.test(model)) {
        genCfg.thinkingConfig = { thinkingLevel: 'low' };
    } else if (/^gemini-3/i.test(model) || /^gemini-flash-lite-latest$/i.test(model)) {
        genCfg.thinkingConfig = { thinkingLevel: 'minimal' };
    } else if (/^gemini-2\.5/i.test(model)) {
        genCfg.thinkingConfig = { thinkingBudget: 0 };
    }

    const body = JSON.stringify({
        systemInstruction: { parts: [{ text: fastWakeOnly ? FAST_WAKE_SYSTEM_PROMPT : (wakeMode ? WAKE_SYSTEM_PROMPT : COMPACT_SYSTEM_PROMPT) }] },
        contents: [{ role: 'user', parts: userParts }],
        generationConfig: genCfg,
    });

    const res = await Up.request(opts.uplinkOpts || Up.options(), {
        host: 'generativelanguage.googleapis.com',
        path: '/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(opts.apiKey),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        timeoutMs: fastWakeOnly ? 5500 : 8500,
    });

    if (res.status < 200 || res.status >= 300) {
        const err = new Error('Gemini HTTP ' + res.status);
        err.httpStatus = res.status;
        err.model = model;
        err.bodySnippet = String(res.body || '').slice(0, 220);
        throw err;
    }
    if (modelCooldowns[model]) delete modelCooldowns[model];

    const data = JSON.parse(res.body);
    const cand = data && data.candidates && data.candidates[0];
    const parts = (cand && cand.content && cand.content.parts) || [];
    let outText = '';
    for (let i = 0; i < parts.length; i++) {
        if (!parts[i].thought && parts[i].text) outText += parts[i].text;
    }
    const parsed = parseJsonLoose(outText);
    if (!parsed || typeof parsed !== 'object') {
        throw new Error('Phản hồi JSON không hợp lệ');
    }
    parsed._modelUsed = model;
    return parsed;
}

async function decodeWithGemini(opts) {
    const candidates = buildModelCandidates(opts.model || 'gemini-3.5-flash-lite', !!opts.wakeMode);
    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
        const model = candidates[i];
        try {
            return await decodeSingleModelWithGemini(opts, model);
        } catch (e) {
            lastErr = e;
            const st = e && e.httpStatus;
            const isTimeout = /timeout/i.test(String((e && e.message) || ''));
            const isModelParamErr = st === 400 && /thinking|not supported|not enabled/i.test(String((e && e.bodySnippet) || ''));
            // Fail over immediately across independent model quota buckets on 429, 404, 5xx, timeout, or model config mismatch
            if (st === 429 || st === 404 || st === 500 || st === 502 || st === 503 || isTimeout || isModelParamErr) {
                markModelCooldown(model, isModelParamErr ? 404 : (st || 503));
                continue;
            }
            break;
        }
    }
    throw lastErr || new Error('Gemini unavailable');
}

async function executePlannedCalls(car, plannedCalls, opts) {
    const actions = [];
    for (let i = 0; i < plannedCalls.length; i++) {
        const tc = plannedCalls[i];
        const r = await car.executeTool(tc.name, tc.args || {}, opts.speakerZone);
        actions.push({
            tool: tc.name,
            args: tc.args || {},
            ok: !!r.ok,
            summaryVi: r.summaryVi,
        });
    }
    const allOk = actions.length > 0 && actions.every((a) => a.ok);
    const replyVi = sanitizePlainQuotes(actions.map((a) => a.summaryVi).join(' · '));
    return {
        at: Date.now(),
        ok: allOk,
        engine: opts.engine,
        speakerZone: opts.speakerZone,
        transcript: sanitizePlainQuotes(opts.transcript),
        replyVi,
        actions,
    };
}

function evaluateOfflineTranscript(offText, wakeMode, speakerZone) {
    if (!offText) return { earlyTurn: null, transcript: '', plannedCalls: [] };
    if (wakeMode) {
        const wkOff = extractHeyBmwWake(offText);
        if (!wkOff.matched) return { earlyTurn: null, transcript: offText, plannedCalls: [], wakeMissed: true };
        if (wkOff.wakeOnly) {
            return {
                earlyTurn: {
                    at: Date.now(),
                    ok: true,
                    ignored: false,
                    wakeOnly: true,
                    engine: 'offline_stt',
                    speakerZone,
                    transcript: offText,
                    replyVi: 'Xin chào, tôi đang lắng nghe…',
                    actions: [],
                },
                transcript: offText,
                plannedCalls: [],
            };
        }
        const mcOffWake = detectMicCheckUtterance(offText, true);
        if (mcOffWake) {
            return {
                earlyTurn: {
                    at: Date.now(),
                    ok: true,
                    micCheck: true,
                    engine: 'offline_stt',
                    speakerZone,
                    transcript: mcOffWake.cleanTranscript,
                    replyVi: 'Mic trần BMW đang nghe rõ - mời đọc câu lệnh điều khiển xe.',
                    actions: [],
                },
                transcript: offText,
                plannedCalls: [],
            };
        }
        return {
            earlyTurn: null,
            transcript: offText,
            plannedCalls: parseOfflineVietnamese(wkOff.commandText, speakerZone),
        };
    }

    const wkOffOpt = extractHeyBmwWake(offText);
    if (wkOffOpt.matched && wkOffOpt.wakeOnly) {
        return {
            earlyTurn: {
                at: Date.now(),
                ok: true,
                ignored: false,
                wakeOnly: true,
                engine: 'offline_stt',
                speakerZone,
                transcript: offText,
                replyVi: 'Xin chào, mời nói câu lệnh tiếp theo…',
                actions: [],
            },
            transcript: offText,
            plannedCalls: [],
        };
    }
    const mcOff = detectMicCheckUtterance(offText, true);
    if (mcOff) {
        return {
            earlyTurn: {
                at: Date.now(),
                ok: true,
                micCheck: true,
                engine: 'offline_stt',
                speakerZone,
                transcript: mcOff.cleanTranscript,
                replyVi: 'Mic trần BMW đang nghe rõ - mời đọc câu lệnh điều khiển xe.',
                actions: [],
            },
            transcript: offText,
            plannedCalls: [],
        };
    }
    return {
        earlyTurn: null,
        transcript: offText,
        plannedCalls: parseOfflineVietnamese(offText, speakerZone),
    };
}

function interpretGeminiReply(gem, o, speakerZone, wakeMode) {
    const engine = 'gemini';
    const transcript = (typeof gem.transcript === 'string' && gem.transcript.trim())
        ? sanitizePlainQuotes(gem.transcript)
        : sanitizePlainQuotes(o.text || '');

    if (wakeMode) {
        const wkCheck = extractHeyBmwWake(transcript || '');
        const hasBmwToken = /bmw|b\.m\.w|\bbm\b|bmv|bimmer|bê\s*em|bê\s*mờ|bi\s*em/i.test(transcript || '');
        if (gem.speechDetected === false || (!wkCheck.matched && !(gem.wakeDetected === true && hasBmwToken))) {
            return {
                earlyTurn: {
                    at: Date.now(),
                    ok: false,
                    ignored: true,
                    wakeOnly: false,
                    engine,
                    speakerZone,
                    transcript: transcript || '',
                    replyVi: '',
                    actions: [],
                },
                transcript,
                plannedCalls: [],
            };
        }
        const mcWake = detectMicCheckUtterance(transcript, !!o.audioWavBase64);
        if (mcWake) {
            return {
                earlyTurn: {
                    at: Date.now(),
                    ok: true,
                    micCheck: true,
                    engine,
                    speakerZone,
                    transcript: mcWake.cleanTranscript,
                    replyVi: 'Mic trần BMW đang nghe rõ - mời đọc câu lệnh điều khiển xe.',
                    actions: [],
                },
                transcript,
                plannedCalls: [],
            };
        }
        const cmdSlice = wkCheck.matched ? wkCheck.commandText : transcript;
        const unsupportedReason = String(gem.unsupportedReason || '').trim();
        const plannedCalls = (!unsupportedReason && cmdSlice)
            ? groundToolCallsAgainstTranscript(cmdSlice, gem.toolCalls, speakerZone)
            : [];
        if (!plannedCalls.length && !unsupportedReason && (gem.wakeOnly === true || wkCheck.wakeOnly)) {
            return {
                earlyTurn: {
                    at: Date.now(),
                    ok: true,
                    ignored: false,
                    wakeOnly: true,
                    engine,
                    speakerZone,
                    transcript: transcript || 'Hey BMW',
                    replyVi: 'Xin chào, tôi đang lắng nghe…',
                    actions: [],
                },
                transcript,
                plannedCalls: [],
            };
        }
        return { earlyTurn: null, transcript, unsupportedReason, plannedCalls, engine };
    }

    if (gem.speechDetected === false && o.audioWavBase64) {
        return {
            earlyTurn: {
                at: Date.now(),
                ok: false,
                engine,
                speakerZone,
                transcript: '',
                replyVi: 'Chưa nghe rõ câu lệnh - mời đọc lại giúp mình.',
                actions: [],
            },
            transcript: '',
            plannedCalls: [],
        };
    }
    const mcAudio = detectMicCheckUtterance(transcript, !!o.audioWavBase64);
    if (mcAudio) {
        return {
            earlyTurn: {
                at: Date.now(),
                ok: true,
                micCheck: true,
                engine,
                speakerZone,
                transcript: mcAudio.cleanTranscript,
                replyVi: 'Mic trần BMW đang nghe rõ - mời đọc câu lệnh điều khiển xe.',
                actions: [],
            },
            transcript,
            plannedCalls: [],
        };
    }
    const unsupportedReason = transcript ? String(gem.unsupportedReason || '').trim() : '';
    const plannedCalls = (transcript && !unsupportedReason)
        ? groundToolCallsAgainstTranscript(transcript, gem.toolCalls, speakerZone)
        : [];
    return { earlyTurn: null, transcript, unsupportedReason, plannedCalls, engine };
}

async function processVoiceOrText(opts) {
    const o = opts || {};
    const wakeMode = !!o.wakeMode;
    const speakerZone = o.speakerZone === 'passenger' ? 'passenger' : 'driver';
    const car = o.carController;
    let transcript = sanitizePlainQuotes(o.text || '');
    let plannedCalls = [];
    let unsupportedReason = '';
    let engine = 'offline';

    // 1. Deterministic fast gate for plain-text commands
    if (transcript && !o.audioWavBase64) {
        if (wakeMode) {
            const wk = extractHeyBmwWake(transcript);
            if (!wk.matched) {
                return {
                    at: Date.now(),
                    ok: false,
                    ignored: true,
                    wakeOnly: false,
                    engine: 'wake_gate',
                    speakerZone,
                    transcript,
                    replyVi: '',
                    actions: [],
                };
            }
            if (wk.wakeOnly) {
                return {
                    at: Date.now(),
                    ok: true,
                    ignored: false,
                    wakeOnly: true,
                    engine: 'wake_gate',
                    speakerZone,
                    transcript,
                    replyVi: 'Xin chào, tôi đang lắng nghe…',
                    actions: [],
                };
            }
            const mcWake = detectMicCheckUtterance(transcript, false);
            if (mcWake) {
                return {
                    at: Date.now(),
                    ok: true,
                    micCheck: true,
                    engine: 'offline',
                    speakerZone,
                    transcript: mcWake.cleanTranscript,
                    replyVi: 'Mic trần BMW đang nghe rõ - mời đọc câu lệnh điều khiển xe.',
                    actions: [],
                };
            }
            plannedCalls = parseOfflineVietnamese(wk.commandText, speakerZone);
        } else {
            const wkOpt = extractHeyBmwWake(transcript);
            if (wkOpt.matched && wkOpt.wakeOnly) {
                return {
                    at: Date.now(),
                    ok: true,
                    ignored: false,
                    wakeOnly: true,
                    engine: 'offline',
                    speakerZone,
                    transcript,
                    replyVi: 'Xin chào, mời nói câu lệnh tiếp theo…',
                    actions: [],
                };
            }
            const mc = detectMicCheckUtterance(transcript, false);
            if (mc) {
                return {
                    at: Date.now(),
                    ok: true,
                    micCheck: true,
                    engine: 'offline',
                    speakerZone,
                    transcript: mc.cleanTranscript,
                    replyVi: 'Mic trần BMW đang nghe rõ - mời đọc câu lệnh điều khiển xe.',
                    actions: [],
                };
            }
            plannedCalls = parseOfflineVietnamese(transcript, speakerZone);
        }
    }

    // 1.5 + 2. Parallel Hybrid Offline Vietnamese STT + Online Gemini Audio Race
    let offlineSttTranscript = '';
    if (!plannedCalls.length && !unsupportedReason && o.audioWavBase64 && !transcript) {
        const hasCustomStt = typeof o.offlineTranscribeFn === 'function';
        const warmReady = !!(o.offlineWorker && o.offlineWorker.sttReady);
        const hasOfflineBundle = !o.apiKey && OfflineAi.probeOfflineAi(o.offlineDir).hasStt;
        const canLocalStt = !o.disableOfflineStt && (hasCustomStt || warmReady || hasOfflineBundle);
        const canCloud = !!o.apiKey;
        const fastWakeOnly = !!(wakeMode && o.fastWakeOnly && canCloud);

        const runLocal = () => (hasCustomStt
            ? o.offlineTranscribeFn({ wavBase64: o.audioWavBase64, speakerZone, wakeMode })
            : OfflineAi.transcribeOfflineVi({
                wavBase64: o.audioWavBase64,
                offlineDir: o.offlineDir,
                workDir: o.workDir,
                worker: o.offlineWorker,
            })).then((r) => ({ ok: true, text: sanitizePlainQuotes((r && r.transcript) || '') }), (err) => ({ ok: false, error: err }));

        const runCloud = () => decodeWithGemini({
            apiKey: o.apiKey,
            model: o.model || 'gemini-3.5-flash-lite',
            audioWavBase64: o.audioWavBase64,
            audioMimeType: o.audioMimeType || 'audio/wav',
            text: '',
            speakerZone,
            wakeMode,
            fastWakeOnly: !!o.fastWakeOnly,
            uplinkOpts: o.uplinkOpts,
        }).then((gem) => ({ ok: true, gem }), (err) => ({ ok: false, error: err }));

        if (canLocalStt && canCloud && !fastWakeOnly) {
            const localP = runLocal();
            const cloudP = runCloud();
            const first = await Promise.race([
                localP.then((r) => ({ src: 'local', r })),
                cloudP.then((r) => ({ src: 'cloud', r })),
            ]);

            if (first.src === 'local') {
                const offText = first.r && first.r.ok ? first.r.text : '';
                offlineSttTranscript = offText;
                const evalOff = evaluateOfflineTranscript(offText, wakeMode, speakerZone);
                if (evalOff.earlyTurn) return evalOff.earlyTurn;
                if (evalOff.plannedCalls.length > 0) {
                    return executePlannedCalls(car, evalOff.plannedCalls, { engine: 'offline_stt', speakerZone, transcript: evalOff.transcript });
                }
                const cloudRes = await cloudP;
                if (cloudRes.ok) {
                    const interp = interpretGeminiReply(cloudRes.gem, o, speakerZone, wakeMode);
                    if (interp.earlyTurn) return interp.earlyTurn;
                    transcript = interp.transcript;
                    unsupportedReason = interp.unsupportedReason || '';
                    plannedCalls = interp.plannedCalls;
                    engine = interp.engine;
                } else {
                    const e = cloudRes.error;
                    if (wakeMode) {
                        return {
                            at: Date.now(), ok: false, ignored: true, wakeOnly: false,
                            netError: e.message, httpStatus: (e && e.httpStatus) || 0,
                            engine: 'wake_net_err', speakerZone, transcript: offText, replyVi: '', actions: [],
                        };
                    }
                    if (offText) {
                        transcript = offText;
                        engine = 'offline_stt';
                    } else {
                        return {
                            at: Date.now(), ok: false, httpStatus: (e && e.httpStatus) || 0,
                            engine: 'net_err', speakerZone, transcript: '', replyVi: formatGeminiErrorVi(e), actions: [],
                        };
                    }
                }
            } else {
                if (first.r.ok) {
                    const interp = interpretGeminiReply(first.r.gem, o, speakerZone, wakeMode);
                    if (interp.earlyTurn) return interp.earlyTurn;
                    transcript = interp.transcript;
                    unsupportedReason = interp.unsupportedReason || '';
                    plannedCalls = interp.plannedCalls;
                    engine = interp.engine;
                } else {
                    const e = first.r.error;
                    const localRes = await localP;
                    const offText = localRes && localRes.ok ? localRes.text : '';
                    offlineSttTranscript = offText;
                    const evalOff = evaluateOfflineTranscript(offText, wakeMode, speakerZone);
                    if (evalOff.earlyTurn) return evalOff.earlyTurn;
                    if (evalOff.plannedCalls.length > 0) {
                        return executePlannedCalls(car, evalOff.plannedCalls, { engine: 'offline_stt', speakerZone, transcript: evalOff.transcript });
                    }
                    if (wakeMode) {
                        return {
                            at: Date.now(), ok: false, ignored: true, wakeOnly: false,
                            netError: e.message, httpStatus: (e && e.httpStatus) || 0,
                            engine: 'wake_net_err', speakerZone, transcript: offText, replyVi: '', actions: [],
                        };
                    }
                    if (offText) {
                        transcript = offText;
                        engine = 'offline_stt';
                    } else {
                        return {
                            at: Date.now(), ok: false, httpStatus: (e && e.httpStatus) || 0,
                            engine: 'net_err', speakerZone, transcript: '', replyVi: formatGeminiErrorVi(e), actions: [],
                        };
                    }
                }
            }
        } else if (canLocalStt && !canCloud) {
            const localRes = await runLocal();
            const offText = localRes && localRes.ok ? localRes.text : '';
            if (offText) {
                const evalOff = evaluateOfflineTranscript(offText, wakeMode, speakerZone);
                if (evalOff.earlyTurn) return evalOff.earlyTurn;
                if (wakeMode && evalOff.wakeMissed) {
                    return {
                        at: Date.now(), ok: false, ignored: true, wakeOnly: false,
                        engine: 'offline_stt', speakerZone, transcript: offText, replyVi: '', actions: [],
                    };
                }
                transcript = evalOff.transcript;
                plannedCalls = evalOff.plannedCalls;
                engine = 'offline_stt';
            } else {
                if (wakeMode) {
                    return {
                        at: Date.now(), ok: false, ignored: true, wakeOnly: false,
                        engine: 'offline_stt', speakerZone, transcript: '', replyVi: '', actions: [],
                    };
                }
                return {
                    at: Date.now(), ok: false, engine: 'offline_stt', speakerZone, transcript: '',
                    replyVi: 'Chưa nghe rõ câu lệnh - mời nói lại gần Mic trần hơn.', actions: [],
                };
            }
        } else if (canCloud) {
            const cloudRes = await runCloud();
            if (cloudRes.ok) {
                const interp = interpretGeminiReply(cloudRes.gem, o, speakerZone, wakeMode);
                if (interp.earlyTurn) return interp.earlyTurn;
                transcript = interp.transcript;
                unsupportedReason = interp.unsupportedReason || '';
                plannedCalls = interp.plannedCalls;
                engine = interp.engine;
            } else {
                const e = cloudRes.error;
                if (wakeMode) {
                    return {
                        at: Date.now(), ok: false, ignored: true, wakeOnly: false,
                        netError: e.message, httpStatus: (e && e.httpStatus) || 0,
                        engine: 'wake_net_err', speakerZone, transcript: '', replyVi: '', actions: [],
                    };
                }
                return {
                    at: Date.now(), ok: false, httpStatus: (e && e.httpStatus) || 0,
                    engine: 'net_err', speakerZone, transcript: '', replyVi: formatGeminiErrorVi(e), actions: [],
                };
            }
        } else if (wakeMode) {
            return {
                at: Date.now(), ok: false, ignored: true, wakeOnly: false,
                engine: 'wake_no_key', speakerZone, transcript: '', replyVi: '', actions: [],
            };
        }
    } else if (!plannedCalls.length && !unsupportedReason && o.apiKey && transcript) {
        // 2B. Online Gemini Fallback for Unfamiliar Text Commands
        try {
            const gem = await decodeWithGemini({
                apiKey: o.apiKey,
                model: o.model || 'gemini-3.5-flash-lite',
                audioWavBase64: '',
                audioMimeType: 'audio/wav',
                text: transcript,
                speakerZone,
                wakeMode,
                fastWakeOnly: false,
                uplinkOpts: o.uplinkOpts,
            });
            const interp = interpretGeminiReply(gem, o, speakerZone, wakeMode);
            if (interp.earlyTurn) return interp.earlyTurn;
            transcript = interp.transcript;
            unsupportedReason = interp.unsupportedReason || '';
            plannedCalls = interp.plannedCalls;
            engine = interp.engine;
        } catch (e) {
            if (!transcript) {
                return {
                    at: Date.now(), ok: false, httpStatus: (e && e.httpStatus) || 0,
                    engine: 'net_err', speakerZone, transcript: '', replyVi: formatGeminiErrorVi(e), actions: [],
                };
            }
        }
    }

    if (unsupportedReason) {
        return {
            at: Date.now(),
            ok: false,
            engine,
            speakerZone,
            transcript: sanitizePlainQuotes(transcript),
            replyVi: sanitizePlainQuotes(unsupportedReason),
            actions: [],
        };
    }

    if (!plannedCalls.length) {
        return {
            at: Date.now(),
            ok: false,
            engine,
            speakerZone,
            transcript: sanitizePlainQuotes(transcript),
            replyVi: transcript
                ? 'Chưa nhận diện được lệnh điều khiển xe (thử: "Điều hoà 22 độ", "Đèn màu cam", "Chế độ Sport").'
                : (offlineSttTranscript ? 'Chưa nghe rõ câu lệnh - mời nói lại gần Mic trần hơn.' : 'Cần dán Gemini API Key trong Cài đặt QR để nhận giọng nói Tiếng Việt.'),
            actions: [],
        };
    }

    return executePlannedCalls(car, plannedCalls, { engine, speakerZone, transcript });
}

const TTS_MODEL_CASCADE = [
    'gemini-3.8-flash-lite-tts',
    'gemini-3.1-flash-tts-preview',
    'gemini-2.5-flash-preview-tts',
];

function normalizeWavPcm16(wavBuf) {
    if (!Buffer.isBuffer(wavBuf) || wavBuf.length <= 46) return wavBuf;
    const hdr = OfflineAi.readWavHeaderInfo(wavBuf);
    if (!hdr || !hdr.valid || hdr.bitsPerSample !== 16 || hdr.dataOffset < 44) return wavBuf;
    const totalSamples = Math.floor(hdr.dataLen / 2);
    if (totalSamples < 32) return wavBuf;

    let sq = 0;
    let cnt = 0;
    const step = totalSamples > 8000 ? 2 : 1;
    for (let i = 0; i < totalSamples; i += step) {
        const s = wavBuf.readInt16LE(hdr.dataOffset + i * 2) / 32768.0;
        sq += s * s;
        cnt++;
    }
    const rms = cnt ? Math.sqrt(sq / cnt) : 0;
    if (rms <= 1e-4) return wavBuf;
    const gain = Math.min(5.8, 0.29 / rms);
    if (Math.abs(gain - 1.0) < 0.08) return wavBuf;

    const out = Buffer.from(wavBuf);
    for (let i = 0; i < totalSamples; i++) {
        const pos = hdr.dataOffset + i * 2;
        const raw = (out.readInt16LE(pos) / 32768.0) * gain;
        let x = raw;
        if (raw > 0.78) x = 0.78 + 0.17 * Math.tanh((raw - 0.78) / 0.25);
        else if (raw < -0.78) x = -0.78 - 0.17 * Math.tanh((-raw - 0.78) / 0.25);
        const iv = Math.max(-32767, Math.min(32767, Math.round(x * 32767.0)));
        out.writeInt16LE(iv, pos);
    }
    return out;
}

function intToWordsVi(n) {
    const num = Math.round(Number(n));
    if (!isFinite(num) || num < 0 || num > 999) return String(n);
    const digits = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'];
    if (num < 10) return digits[num];
    const readTwo = (v) => {
        const t = Math.floor(v / 10);
        const u = v % 10;
        if (t === 1) return 'mười' + (u === 0 ? '' : (u === 5 ? ' lăm' : (' ' + digits[u])));
        const head = digits[t] + ' mươi';
        if (u === 0) return head;
        if (u === 1) return head + ' mốt';
        if (u === 4) return head + ' tư';
        if (u === 5) return head + ' lăm';
        return head + ' ' + digits[u];
    };
    if (num < 100) return readTwo(num);
    const h = Math.floor(num / 100);
    const rem = num % 100;
    if (rem === 0) return digits[h] + ' trăm';
    if (rem < 10) return digits[h] + ' trăm lẻ ' + digits[rem];
    return digits[h] + ' trăm ' + readTwo(rem);
}

/**
 * Expand numbers, decimals, percentages and abbreviations into full Vietnamese words
 * so offline espeak-ng + Piper TTS never spells out characters or breaks at decimal dots.
 */
function formatOfflineSpeechTextVi(rawText) {
    let s = formatSpeechTextVi(rawText)
        .replace(/\bB\s+M\s+W\b/gi, 'bi em')
        .replace(/\bBMW\b/gi, 'bi em')
        .replace(/(\d+)[.,](\d+)\s*%/g, (_, a, b) => intToWordsVi(a) + ' phẩy ' + intToWordsVi(b) + ' phần trăm')
        .replace(/(\d+)\s*%/g, (_, a) => intToWordsVi(a) + ' phần trăm')
        .replace(/(\d+)[.,](\d+)/g, (_, a, b) => intToWordsVi(a) + ' phẩy ' + intToWordsVi(b))
        .replace(/\b(\d{1,3})\b/g, (_, a) => intToWordsVi(a))
        .replace(/%/g, ' phần trăm')
        .replace(/\s+/g, ' ')
        .trim();
    return s;
}

function pcmToWav24kMono(pcmBuf, sampleRate) {
    const sr = sampleRate || 24000;
    const hdr = Buffer.alloc(44);
    hdr.write('RIFF', 0);
    hdr.writeUInt32LE(36 + pcmBuf.length, 4);
    hdr.write('WAVE', 8);
    hdr.write('fmt ', 12);
    hdr.writeUInt32LE(16, 16);
    hdr.writeUInt16LE(1, 20);
    hdr.writeUInt16LE(1, 22);
    hdr.writeUInt32LE(sr, 24);
    hdr.writeUInt32LE(sr * 2, 28);
    hdr.writeUInt16LE(2, 32);
    hdr.writeUInt16LE(16, 34);
    hdr.write('data', 36);
    hdr.writeUInt32LE(pcmBuf.length, 40);
    return Buffer.concat([hdr, pcmBuf]);
}

function formatSpeechTextVi(rawText) {
    let s = sanitizePlainQuotes(rawText)
        .replace(/^[✓✔•*\-\s]+/, '')
        .replace(/\s*·\s*/g, ', ')
        .replace(/°C/gi, ' độ')
        .replace(/°/g, ' độ')
        .replace(/(\d+)\.(\d+)\s*V\b/gi, '$1 phẩy $2 vôn')
        .replace(/(\d+)\.(\d+)\s*bar\b/gi, '$1 phẩy $2 ba')
        .replace(/\bkm\b/gi, 'ki lô mét')
        .replace(/\bBMW\b/gi, 'B M W')
        .replace(/\bAC\b/g, 'điều hòa')
        .replace(/\s+/g, ' ')
        .trim();
    if (s.length > 220) s = s.slice(0, 220);
    return s;
}

async function synthesizeVietnameseTts(opts) {
    const o = opts || {};
    const spoken = formatSpeechTextVi(o.text || '');
    if (!spoken || !o.apiKey) return null;

    const budget = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 9000;
    const deadline = Date.now() + budget;
    const log = typeof o.log === 'function' ? o.log : () => {};
    for (let i = 0; i < TTS_MODEL_CASCADE.length; i++) {
        const model = TTS_MODEL_CASCADE[i];
        const left = deadline - Date.now();
        if (left < 800) { log('Gemini TTS: out of time before ' + model); break; }
        const body = JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Đọc tự nhiên, rõ ràng, ngắn gọn bằng tiếng Việt: ' + spoken }] }],
            generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                    voiceConfig: {
                        prebuiltVoiceConfig: { voiceName: o.voiceName || 'Kore' },
                    },
                },
            },
        });
        try {
            const res = await Up.request(o.uplinkOpts || Up.options(), {
                host: 'generativelanguage.googleapis.com',
                path: '/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(o.apiKey),
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
                timeoutMs: left,
            });
            if (res.status < 200 || res.status >= 300) { log('Gemini TTS ' + model + ': HTTP ' + res.status + ' ' + String(res.body || '').replace(/\s+/g, ' ').slice(0, 140)); continue; }
            const data = JSON.parse(res.body);
            const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
            let inline = null;
            for (let p = 0; p < parts.length; p++) {
                if (parts[p] && parts[p].inlineData && parts[p].inlineData.data) {
                    inline = parts[p].inlineData;
                    break;
                }
            }
            if (!inline) { log('Gemini TTS ' + model + ': no audio in reply'); continue; }
            const raw = Buffer.from(inline.data, 'base64');
            if (raw.length < 200) continue;
            const isWav = raw.length > 44 && raw.slice(0, 4).toString('ascii') === 'RIFF';
            const rateM = /rate=(\d+)/i.exec(String(inline.mimeType || ''));
            const sr = rateM ? Number(rateM[1]) : 24000;
            const wavBuffer = normalizeWavPcm16(isWav ? raw : pcmToWav24kMono(raw, sr));
            const dataBytes = Math.max(0, wavBuffer.length - 44);
            const durationMs = Math.round((dataBytes / (sr * 2)) * 1000);
            return { wavBuffer, durationMs, model, spoken };
        } catch (e) { log('Gemini TTS ' + model + ': ' + (e && e.message)); }
    }
    return null;
}

module.exports = {
    sanitizePlainQuotes,
    normalizeViOrthography,
    extractHeyBmwWake,
    detectMicCheckUtterance,
    detectPhysicalOnlyUnsupported,
    parseOfflineVietnamese,
    groundToolCallsAgainstTranscript,
    resetModelCooldowns,
    buildModelCandidates,
    formatGeminiErrorVi,
    formatSpeechTextVi,
    formatOfflineSpeechTextVi,
    synthesizeVietnameseTts,
    processVoiceOrText,
};
