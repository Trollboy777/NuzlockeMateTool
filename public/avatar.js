/*
 * avatar.js - visuele Digital Human-avatar voor Nuzlocke Mate.
 *
 * Rendert alle frames op één enkel <canvas> (540x720) met vooraf gedecodeerde
 * offscreen-buffers en een zachte oog/mond-overlay voor blink & talking,
 * zodat er nul kleur- of decode-flikkering optreedt.
 */
(function () {
    "use strict";

    /* ===================== Configuratie ===================== */

    const AVATAR_BASE = "/avatars";
    const CANVAS_W = 540;
    const CANVAS_H = 720;

    const STORAGE_KEYS = {
        avatar: "nuzlockeMate.visualAvatar",
        muted: "nuzlockeMate.muted",
        energy: "nuzlockeMate.voiceEnergy"
    };

    const FILE_PREFIX = { male: "m", female: "f" };

    const FRAME_FILES = {
        neutral: "neutral",
        blink: "neutral_blink",
        talking: "neutral_talking",
        happy: "happy",
        thinking: "thinking",
        worried: "worried",
        sad: "sad",
        surprised: "surprised"
    };

    const EMOTION_TO_FRAME = {
        neutral: "neutral",
        happy: "happy",
        excited: "happy",
        thinking: "thinking",
        worried: "worried",
        serious: "worried",
        sad: "sad",
        surprised: "surprised"
    };

    // Genormaliseerde gezichtscoördinaten (3:4 portret) voor zachte oog/mond-blending
    const FACE_MASKS = {
        blink: [
            { cx: 0.432, cy: 0.241, rx: 0.054, ry: 0.032 }, // linkeroog
            { cx: 0.568, cy: 0.241, rx: 0.054, ry: 0.032 }  // rechteroog
        ],
        talking: [
            { cx: 0.500, cy: 0.323, rx: 0.066, ry: 0.029 }  // mond
        ]
    };

    const BLINK_FRAMES = ["neutral", "happy"];

    const SPEECH_PROFILES = {
        neutral: { rate: 1.00, pitch: 1.00 },
        happy: { rate: 1.06, pitch: 1.10 },
        excited: { rate: 1.09, pitch: 1.12 },
        surprised: { rate: 1.08, pitch: 1.13 },
        worried: { rate: 0.98, pitch: 1.01 },
        sad: { rate: 0.90, pitch: 0.88 },
        thinking: { rate: 0.96, pitch: 0.97 },
        serious: { rate: 0.94, pitch: 0.93 }
    };

    const FEMALE_VOICE_HINT = /female|woman|girl|zira|aria|jenny|samantha|victoria|karen|moira|tessa|fiona|sara|susan|hazel|linda|heather|catherine|anna|ellen|claire|google us english female|google uk english female|microsoft zira|microsoft aria|microsoft jenny/;
    const MALE_VOICE_HINT = /male|man|david|mark|guy|daniel|george|alex|fred|ryan|thomas|james|xander|microsoft david|microsoft mark|microsoft guy|google us english male|google uk english male/;

    const STATUS_LABELS = {
        idle: "Ready for your run",
        listening: "Listening...",
        thinking: "Calculating strategy...",
        speaking: "Speaking"
    };

    const LANG_CODES = { nl: "nl-NL", en: "en-US" };

    const BLINK_INTERVAL_MS = [3200, 5200];
    const BLINK_DURATION_MS = [130, 180];
    const LIPSYNC_INTERVAL_MS = [280, 380];
    const EMOTION_HOLD_MS = 4000;
    const SPEECH_START_TIMEOUT_MS = 6000;
    const MAX_CHUNK_CHARS = 180;

    const NL_WORDS = new Set((
        "de het een en van je jij jouw ik dat niet met voor op te zijn ook maar wel naar als dan hoe wat " +
        "kan moet heb hebt wordt worden werd bij deze die dit nog om uit eerst daar hier mijn ze heeft " +
        "zou kunnen mag alleen alle meer meest zo er na omdat elk andere gewoon heel veel beide " +
        "onze haar waar wanneer welke goed beter sterk gebruik zodat tegen tussen"
    ).split(" "));

    const EN_WORDS = new Set((
        "the and to you your that for with are it this be can have not but will should at from or as if " +
        "then which they their when what a an use avoid against effective does do would could also only any " +
        "all more most than so there into about before after because each every other just very much both " +
        "up out its his her our been has where who how why best better strong moves move damage level team"
    ).split(" "));

    /* ===================== Toestand ===================== */

    const el = {};
    let displayCanvas = null;
    let displayCtx = null;
    let ready = false;

    let visualAvatar = "male";
    let muted = false;
    let voiceEnergy = 0; // -50 (Soft / Calm) tot +50 (Bright / Happy)
    let status = "idle";
    let emotionFrame = "neutral";

    let frameBuffers = {};   // { key: HTMLCanvasElement }
    let regionPatches = {};  // { blink: HTMLCanvasElement, talking: HTMLCanvasElement }
    let failedFrames = {};
    let frameGeneration = 0;
    let lastDrawnSignature = "";

    let clockTimer = null;
    let mouthOpen = false;
    let holdTimer = null;

    const synth = ("speechSynthesis" in window && "SpeechSynthesisUtterance" in window)
        ? window.speechSynthesis : null;
    let voices = [];
    let speechToken = 0;
    let startGuard = null;
    let lipSyncing = false;
    let activeUtterance = null;

    /* ===================== Hulpfuncties ===================== */

    function rand(range) {
        return range[0] + Math.random() * (range[1] - range[0]);
    }

    function clamp(val, min, max) {
        return Math.max(min, Math.min(max, val));
    }

    function readStorage(key) {
        try { return window.localStorage.getItem(key); } catch (e) { return null; }
    }

    function writeStorage(key, value) {
        try { window.localStorage.setItem(key, value); } catch (e) { /* privémodus */ }
    }

    function normalizeEmotion(name) {
        const key = typeof name === "string" ? name.trim().toLowerCase() : "";
        return Object.prototype.hasOwnProperty.call(EMOTION_TO_FRAME, key) ? key : "neutral";
    }

    function baseFrame() {
        return status === "thinking" ? "thinking" : emotionFrame;
    }

    function describeVoiceEnergy(energy) {
        if (energy <= -30) return "Soft & Calm";
        if (energy <= -10) return "Gentle";
        if (energy >= 30) return "Bright & Happy";
        if (energy >= 10) return "Upbeat";
        return "Balanced";
    }

    /* ===================== Offscreen Canvas & Rendering ===================== */

    function ensureDisplayCanvas() {
        if (displayCanvas) return;
        displayCanvas = document.createElement("canvas");
        displayCanvas.width = CANVAS_W;
        displayCanvas.height = CANVAS_H;
        displayCanvas.className = "avatar-frame avatar-canvas is-active";
        displayCanvas.setAttribute("aria-hidden", "true");
        displayCtx = displayCanvas.getContext("2d", { alpha: false });
        el.portrait.insertBefore(displayCanvas, el.portrait.firstChild);
    }

    function rasterizeToBuffer(img) {
        const buffer = document.createElement("canvas");
        buffer.width = CANVAS_W;
        buffer.height = CANVAS_H;
        const ctx = buffer.getContext("2d", { alpha: false });
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
        ctx.drawImage(img, 0, 0, CANVAS_W, CANVAS_H);
        return buffer;
    }

    function buildFeatheredPatch(sourceBuffer, ellipses) {
        const patch = document.createElement("canvas");
        patch.width = CANVAS_W;
        patch.height = CANVAS_H;
        const ctx = patch.getContext("2d");
        ctx.drawImage(sourceBuffer, 0, 0);

        const mask = document.createElement("canvas");
        mask.width = CANVAS_W;
        mask.height = CANVAS_H;
        const mCtx = mask.getContext("2d");

        ellipses.forEach(function (e) {
            const cx = e.cx * CANVAS_W;
            const cy = e.cy * CANVAS_H;
            const rx = e.rx * CANVAS_W;
            const ry = e.ry * CANVAS_H;

            mCtx.save();
            mCtx.translate(cx, cy);
            mCtx.scale(rx, ry);
            const grad = mCtx.createRadialGradient(0, 0, 0.55, 0, 0, 1.0);
            grad.addColorStop(0, "rgba(0, 0, 0, 1)");
            grad.addColorStop(1, "rgba(0, 0, 0, 0)");
            mCtx.fillStyle = grad;
            mCtx.beginPath();
            mCtx.arc(0, 0, 1, 0, Math.PI * 2);
            mCtx.fill();
            mCtx.restore();
        });

        ctx.globalCompositeOperation = "destination-in";
        ctx.drawImage(mask, 0, 0);
        return patch;
    }

    function buildFrames() {
        ensureDisplayCanvas();
        frameGeneration++;
        const currentGen = frameGeneration;

        frameBuffers = {};
        regionPatches = {};
        failedFrames = {};
        lastDrawnSignature = "";
        el.missing.hidden = true;

        const prefix = FILE_PREFIX[visualAvatar];
        Object.keys(FRAME_FILES).forEach(function (key) {
            const img = new Image();
            img.decoding = "async";

            img.addEventListener("error", function () {
                if (currentGen !== frameGeneration) return;
                failedFrames[key] = true;
                console.warn("[NuzlockeAvatar] Image failed to load:", img.src);
                render(true);
            }, { once: true });

            img.addEventListener("load", function () {
                if (currentGen !== frameGeneration) return;
                const buffer = rasterizeToBuffer(img);
                frameBuffers[key] = buffer;

                if (FACE_MASKS[key]) {
                    regionPatches[key] = buildFeatheredPatch(buffer, FACE_MASKS[key]);
                }

                render(true);
            }, { once: true });

            img.src = AVATAR_BASE + "/" + visualAvatar + "/" + prefix + "_" + FRAME_FILES[key] + ".jpg";
        });
    }

    function showFrame(key, force) {
        if (!displayCtx) return;

        const neutralBuf = frameBuffers.neutral || null;
        const patch = regionPatches[key] || null;
        const directBuf = frameBuffers[key] || neutralBuf;

        if (!directBuf && !neutralBuf) {
            if (failedFrames.neutral) {
                el.missing.hidden = false;
            }
            return;
        }

        el.missing.hidden = true;

        // Gebruik de vaste neutral-onderlaag + zachte oog/mond-patch voor blink en talking
        if (neutralBuf && patch && (key === "blink" || key === "talking")) {
            const sig = visualAvatar + ":patch:" + key;
            if (!force && sig === lastDrawnSignature) return;
            displayCtx.drawImage(neutralBuf, 0, 0);
            displayCtx.drawImage(patch, 0, 0);
            lastDrawnSignature = sig;
            return;
        }

        const resolvedKey = frameBuffers[key] ? key : "neutral";
        const sig = visualAvatar + ":full:" + resolvedKey;
        if (!force && sig === lastDrawnSignature) return;
        displayCtx.drawImage(directBuf, 0, 0);
        lastDrawnSignature = sig;
    }

    function render(force) {
        if (status === "speaking") {
            showFrame(mouthOpen ? "talking" : "neutral", Boolean(force));
            return;
        }
        showFrame(baseFrame(), Boolean(force));
    }

    /* ===================== Klok: knipperen en lip-sync ===================== */

    function stopClock() {
        if (clockTimer !== null) {
            clearTimeout(clockTimer);
            clockTimer = null;
        }
    }

    function canBlink() {
        return (status === "idle" || status === "listening") && BLINK_FRAMES.indexOf(emotionFrame) !== -1;
    }

    function scheduleBlink() {
        clockTimer = setTimeout(function () {
            if (!canBlink()) {
                scheduleBlink();
                return;
            }
            showFrame("blink", false);
            clockTimer = setTimeout(function () {
                render(false);
                scheduleBlink();
            }, rand(BLINK_DURATION_MS));
        }, rand(BLINK_INTERVAL_MS));
    }

    function tickLipSync() {
        mouthOpen = !mouthOpen;
        showFrame(mouthOpen ? "talking" : "neutral", false);
        clockTimer = setTimeout(tickLipSync, rand(LIPSYNC_INTERVAL_MS));
    }

    function refreshClock() {
        stopClock();
        const speaking = status === "speaking";

        if (speaking) {
            mouthOpen = false;
            showFrame("neutral", false);
            if (lipSyncing) {
                tickLipSync();
            }
            return;
        }

        mouthOpen = false;
        scheduleBlink();
    }

    /* ===================== Status en emotie ===================== */

    function applyStatus(next) {
        status = Object.prototype.hasOwnProperty.call(STATUS_LABELS, next) ? next : "idle";
        el.stage.dataset.status = status;
        el.label.textContent = STATUS_LABELS[status];
        render(false);
        refreshClock();
    }

    function clearHold() {
        if (holdTimer !== null) {
            clearTimeout(holdTimer);
            holdTimer = null;
        }
    }

    function scheduleEmotionDecay() {
        clearHold();
        if (emotionFrame === "neutral") return;
        holdTimer = setTimeout(function () {
            holdTimer = null;
            if (status === "speaking" || status === "thinking") return;
            emotionFrame = "neutral";
            render(false);
            refreshClock();
        }, EMOTION_HOLD_MS);
    }

    /* ===================== Tekst voorbereiden voor TTS ===================== */

    function detectLanguage(text) {
        const words = text.toLowerCase().match(/[a-zà-ÿ']+/g) || [];
        let nl = 0;
        let en = 0;
        words.forEach(function (word) {
            if (NL_WORDS.has(word)) nl++;
            else if (EN_WORDS.has(word)) en++;
        });
        return nl > en ? "nl" : "en";
    }

    function cleanForSpeech(text, lang) {
        const times = lang === "nl" ? "keer" : "times";
        return text
            .replace(/\r/g, "")
            .split("\n")
            .map(function (raw) {
                let line = raw.trim();
                line = line.replace(/^(?:[-*•–—]\s+|#{1,6}\s+|>\s+)/, "");
                line = line.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
                line = line.replace(/https?:\/\/\S+/g, "");
                line = line.replace(/\*\*|__|~~|`+|\*/g, "");
                line = line.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "");
                line = line.replace(/(\d+(?:[.,]\d+)?)\s?[x×](?![a-z0-9])/gi, "$1 " + times);
                line = line.replace(/\s*[→⇒]\s*/g, ", ").replace(/\s+[–—-]\s+/g, ", ");
                line = line.replace(/\s+/g, " ").trim();
                if (line && !/[.!?:]$/.test(line)) line += ".";
                return line;
            })
            .filter(Boolean)
            .join(" ");
    }

    function splitIntoChunks(text) {
        const chunks = [];
        text.split(/(?<=[.!?])\s+/).forEach(function (sentence) {
            let rest = sentence.trim();
            while (rest.length > MAX_CHUNK_CHARS) {
                let cut = rest.lastIndexOf(", ", MAX_CHUNK_CHARS);
                if (cut < 40) cut = rest.lastIndexOf(" ", MAX_CHUNK_CHARS);
                if (cut < 1) cut = MAX_CHUNK_CHARS;
                chunks.push(rest.slice(0, cut + 1).trim());
                rest = rest.slice(cut + 1).trim();
            }
            if (rest) chunks.push(rest);
        });
        return chunks;
    }

    /* ===================== Text-to-Speech ===================== */

    function normLang(lang) {
        return String(lang || "").replace("_", "-").toLowerCase();
    }

    function loadVoices() {
        try { voices = synth.getVoices() || []; } catch (e) { voices = []; }
    }

    function scoreVoiceGender(voice, wantFemale) {
        const name = (voice.name || "").toLowerCase();
        const isFemale = FEMALE_VOICE_HINT.test(name);
        const isMale = MALE_VOICE_HINT.test(name);

        if (wantFemale) {
            if (isFemale && !isMale) return 0;
            if (isFemale) return 1;
            if (isMale) return 4;
            return 2;
        }
        if (isMale && !isFemale) return 0;
        if (isMale) return 1;
        if (isFemale) return 4;
        return 2;
    }

    function pickVoice(lang) {
        if (!voices.length) loadVoices();
        const preferred = lang === "nl" ? ["nl-nl", "nl-be", "nl"] : ["en-us", "en-gb", "en"];
        const candidates = voices.filter(function (v) { return normLang(v.lang).indexOf(lang) === 0; });
        const pool = candidates.length ? candidates : voices;
        if (!pool.length) return null;

        const wantFemale = visualAvatar === "female";

        function rank(v) {
            const genderScore = scoreVoiceGender(v, wantFemale) * 10;
            const langIdx = preferred.indexOf(normLang(v.lang));
            const langScore = (langIdx === -1 ? preferred.length : langIdx) * 2;
            const localScore = v.localService ? 0 : 1;
            return genderScore + langScore + localScore;
        }

        return pool.slice().sort(function (a, b) { return rank(a) - rank(b); })[0];
    }

    function computeFinalSpeechParams(baseProfile) {
        const normalizedEnergy = clamp(voiceEnergy, -50, 50) / 50;
        const genderPitchOffset = visualAvatar === "female" ? 0.08 : -0.07;

        const rate = clamp(baseProfile.rate + normalizedEnergy * 0.13, 0.75, 1.35);
        const pitch = clamp(baseProfile.pitch + genderPitchOffset + normalizedEnergy * 0.14, 0.65, 1.55);

        return { rate: rate, pitch: pitch };
    }

    function cancelSpeech() {
        speechToken++;
        if (startGuard !== null) {
            clearTimeout(startGuard);
            startGuard = null;
        }
        lipSyncing = false;
        activeUtterance = null;
        if (synth) {
            try { synth.cancel(); } catch (e) { /* negeren */ }
        }
    }

    function finishSpeaking() {
        lipSyncing = false;
        if (startGuard !== null) {
            clearTimeout(startGuard);
            startGuard = null;
        }
        applyStatus("idle");
        scheduleEmotionDecay();
    }

    function speakChunk(chunks, index, token, lang, profile) {
        if (token !== speechToken) return;
        if (index >= chunks.length) {
            finishSpeaking();
            return;
        }
        let utterance;
        try {
            utterance = new SpeechSynthesisUtterance(chunks[index]);
            const voice = pickVoice(lang);
            const params = computeFinalSpeechParams(profile);

            utterance.lang = voice ? voice.lang : LANG_CODES[lang];
            if (voice) utterance.voice = voice;
            utterance.rate = params.rate;
            utterance.pitch = params.pitch;
            utterance.volume = 1;

            utterance.onstart = function () {
                if (token !== speechToken) return;
                if (startGuard !== null) {
                    clearTimeout(startGuard);
                    startGuard = null;
                }
                if (!lipSyncing) {
                    lipSyncing = true;
                    refreshClock();
                }
            };
            utterance.onend = function () {
                if (token !== speechToken) return;
                speakChunk(chunks, index + 1, token, lang, profile);
            };
            utterance.onerror = function (event) {
                if (token !== speechToken) return;
                console.warn("[NuzlockeAvatar] Speech error:", event && event.error);
                cancelSpeech();
                finishSpeaking();
            };
            activeUtterance = utterance;
            synth.speak(utterance);
        } catch (error) {
            console.warn("[NuzlockeAvatar] Speak failed:", error);
            cancelSpeech();
            finishSpeaking();
        }
    }

    function unlockSpeech() {
        if (!synth || muted) return;
        try {
            const warmup = new SpeechSynthesisUtterance(" ");
            warmup.volume = 0;
            synth.speak(warmup);
        } catch (e) { /* negeren */ }
    }

    /* ===================== Publieke acties ===================== */

    function beginTurn() {
        cancelSpeech();
        clearHold();
        emotionFrame = "neutral";
        unlockSpeech();
        applyStatus("thinking");
    }

    function showBubble(text) {
        el.bubble.textContent = text;
        el.bubble.hidden = !text;
    }

    function speak(reply, emotionName) {
        const rawText = typeof reply === "string" ? reply.trim() : "";
        const emotion = normalizeEmotion(emotionName);

        showBubble(rawText);
        cancelSpeech();
        clearHold();
        emotionFrame = EMOTION_TO_FRAME[emotion];

        let chunks = [];
        let lang = "en";
        if (synth && !muted && rawText) {
            lang = detectLanguage(rawText);
            chunks = splitIntoChunks(cleanForSpeech(rawText, lang));
        }

        if (!chunks.length) {
            applyStatus("idle");
            scheduleEmotionDecay();
            return;
        }

        const token = speechToken;
        const profile = SPEECH_PROFILES[emotion];
        applyStatus("speaking");

        setTimeout(function () {
            speakChunk(chunks, 0, token, lang, profile);
        }, 60);

        startGuard = setTimeout(function () {
            if (token !== speechToken || lipSyncing) return;
            console.warn("[NuzlockeAvatar] Speech did not start; continuing silently.");
            cancelSpeech();
            finishSpeaking();
        }, SPEECH_START_TIMEOUT_MS);
    }

    function stopSpeech() {
        const wasSpeaking = status === "speaking";
        cancelSpeech();
        if (wasSpeaking) finishSpeaking();
    }

    function showError() {
        cancelSpeech();
        clearHold();
        emotionFrame = "worried";
        applyStatus("idle");
        scheduleEmotionDecay();
    }

    function settle() {
        if (status === "thinking") applyStatus("idle");
    }

    function setTyping(isTyping) {
        if (isTyping && status === "idle") applyStatus("listening");
        else if (!isTyping && status === "listening") applyStatus("idle");
    }

    function setVisualAvatar(choice) {
        if (!Object.prototype.hasOwnProperty.call(FILE_PREFIX, choice)) return;
        visualAvatar = choice;
        writeStorage(STORAGE_KEYS.avatar, choice);
        el.stage.dataset.avatar = choice;
        el.radios.forEach(function (radio) { radio.checked = radio.value === choice; });
        stopClock();
        buildFrames();
        render(true);
        refreshClock();
    }

    function updateMuteButton() {
        el.muteButton.setAttribute("aria-pressed", String(muted));
        el.muteLabel.textContent = muted ? "Voice off" : "Voice on";
    }

    function setMuted(value) {
        muted = Boolean(value);
        writeStorage(STORAGE_KEYS.muted, muted ? "1" : "0");
        updateMuteButton();
        if (muted) stopSpeech();
    }

    function setVoiceEnergy(value) {
        const parsed = Number(value);
        voiceEnergy = Number.isFinite(parsed) ? clamp(parsed, -50, 50) : 0;
        writeStorage(STORAGE_KEYS.energy, String(voiceEnergy));

        if (el.energySlider) {
            el.energySlider.value = String(voiceEnergy);
        }
        if (el.energyLabel) {
            el.energyLabel.textContent = describeVoiceEnergy(voiceEnergy);
        }
    }

    /* ===================== Initialisatie ===================== */

    function init() {
        el.stage = document.getElementById("avatar-stage");
        el.portrait = document.getElementById("avatar-portrait");
        el.label = document.getElementById("avatar-status-label");
        el.missing = document.getElementById("avatar-missing");
        el.bubble = document.getElementById("avatar-bubble");
        el.muteButton = document.getElementById("mute-button");
        el.muteLabel = document.getElementById("mute-label");
        el.energySlider = document.getElementById("voice-energy");
        el.energyLabel = document.getElementById("voice-energy-label");
        el.radios = Array.prototype.slice.call(document.querySelectorAll('input[name="visual-avatar"]'));

        if (!el.stage || !el.portrait || !el.label || !el.missing || !el.bubble ||
            !el.muteButton || !el.muteLabel) {
            console.warn("[NuzlockeAvatar] Avatar panel not found in HTML; chat running standalone.");
            return;
        }

        const storedAvatar = readStorage(STORAGE_KEYS.avatar);
        if (Object.prototype.hasOwnProperty.call(FILE_PREFIX, storedAvatar)) visualAvatar = storedAvatar;
        muted = readStorage(STORAGE_KEYS.muted) === "1";

        const storedEnergy = readStorage(STORAGE_KEYS.energy);
        if (storedEnergy !== null) {
            setVoiceEnergy(Number(storedEnergy));
        } else {
            setVoiceEnergy(0);
        }

        if (synth) {
            loadVoices();
            try { synth.addEventListener("voiceschanged", loadVoices); } catch (e) { synth.onvoiceschanged = loadVoices; }
        } else {
            el.muteButton.disabled = true;
            el.muteLabel.textContent = "No speech API";
            el.muteButton.title = "Speech synthesis is not supported in this browser";
        }

        el.radios.forEach(function (radio) {
            radio.addEventListener("change", function () {
                if (radio.checked) setVisualAvatar(radio.value);
            });
        });

        el.muteButton.addEventListener("click", function () { setMuted(!muted); });

        if (el.energySlider) {
            el.energySlider.addEventListener("input", function () {
                setVoiceEnergy(el.energySlider.value);
            });
        }

        window.addEventListener("pagehide", cancelSpeech);

        ready = true;
        if (synth) updateMuteButton();
        setVisualAvatar(visualAvatar);
        applyStatus("idle");
    }

    function safe(fn) {
        return function () {
            if (!ready) return undefined;
            try {
                return fn.apply(null, arguments);
            } catch (error) {
                console.warn("[NuzlockeAvatar]", error);
                return undefined;
            }
        };
    }

    window.NuzlockeAvatar = Object.freeze({
        beginTurn: safe(beginTurn),
        speak: safe(speak),
        showError: safe(showError),
        settle: safe(settle),
        setTyping: safe(setTyping),
        setStatus: safe(applyStatus),
        setVisualAvatar: safe(setVisualAvatar),
        getVisualAvatar: function () { return visualAvatar; },
        setMuted: safe(setMuted),
        isMuted: function () { return muted; },
        setVoiceEnergy: safe(setVoiceEnergy),
        getVoiceEnergy: function () { return voiceEnergy; },
        stopSpeech: safe(stopSpeech),
        getState: function () {
            return {
                status: status,
                emotionFrame: emotionFrame,
                muted: muted,
                voiceEnergy: voiceEnergy,
                visualAvatar: visualAvatar,
                ttsSupported: Boolean(synth)
            };
        }
    });

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();