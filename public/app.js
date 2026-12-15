const form = document.getElementById("chat-form");
const input = document.getElementById("message-input");
const messages = document.getElementById("messages");
const status = document.getElementById("status");
const micButton = document.getElementById("mic-button");

const chatHistory = [];
const avatar = window.NuzlockeAvatar || null;

function callAvatar(method, ...args) {
    try {
        if (avatar && typeof avatar[method] === "function") {
            avatar[method](...args);
        }
    } catch (error) {
        console.warn(`Avatar.${method} failed:`, error);
    }
}

function addMessage(text, role) {
    const element = document.createElement("div");
    element.className = `message ${role}`;
    element.textContent = text;
    messages.appendChild(element);
    messages.scrollTop = messages.scrollHeight;
}

input.addEventListener("input", () => {
    callAvatar("setTyping", input.value.trim().length > 0);
});

// --- Speech-to-Text (inspreken zonder automatisch versturen) ---
const SpeechRecognitionApi = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = null;
let micListening = false;
let micBaseText = "";
let micFinalText = "";

if (micButton && !SpeechRecognitionApi) {
    micButton.disabled = true;
    micButton.textContent = "No mic";
    micButton.title = "Speech recognition is not supported in this browser";
}

if (micButton && SpeechRecognitionApi) {
    recognition = new SpeechRecognitionApi();
    recognition.lang = "en-US";
    recognition.interimResults = true;
    recognition.continuous = true;

    recognition.onstart = () => {
        micListening = true;
        micButton.textContent = "Stop";
        micButton.setAttribute("aria-pressed", "true");
        status.textContent = "Listening... Click Stop when finished, then Send.";
        callAvatar("setStatus", "listening");
    };

    recognition.onresult = (event) => {
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
            const piece = event.results[i][0].transcript;
            if (event.results[i].isFinal) {
                micFinalText += piece;
            } else {
                interim += piece;
            }
        }
        const spokenPart = `${micFinalText} ${interim}`.trim();
        input.value = [micBaseText, spokenPart].filter(Boolean).join(" ");
    };

    recognition.onerror = (event) => {
        const reason = event?.error;
        if (reason === "not-allowed" || reason === "service-not-allowed") {
            status.textContent = "Microphone blocked. Please allow mic access in your browser.";
        } else if (reason !== "no-speech" && reason !== "aborted") {
            status.textContent = "Could not listen. Please try again.";
        }
    };

    recognition.onend = () => {
        micListening = false;
        micButton.textContent = "Mic";
        micButton.setAttribute("aria-pressed", "false");
        micFinalText = "";
        micBaseText = "";

        if (status.textContent.startsWith("Listening...")) {
            status.textContent = "";
        }

        if (status.textContent !== "Nuzlocke Mate is thinking...") {
            callAvatar("setStatus", "idle");
        }
        input.focus();
    };

    micButton.addEventListener("click", () => {
        callAvatar("stopSpeech");

        if (micListening) {
            recognition.stop();
            return;
        }

        micBaseText = input.value.trim();
        micFinalText = "";
        try {
            recognition.start();
        } catch {
            status.textContent = "Microphone is already active.";
        }
    });
}

// --- Chat versturen ---
form.addEventListener("submit", async (event) => {
    event.preventDefault();

    if (recognition && micListening) {
        micFinalText = "";
        micBaseText = "";
        recognition.abort();
    }

    const message = input.value.trim();
    if (!message) return;

    addMessage(message, "user");
    input.value = "";
    status.textContent = "Nuzlocke Mate is thinking...";

    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;

    chatHistory.push({
        role: "user",
        content: message
    });

    callAvatar("beginTurn");

    try {
        const response = await fetch("/chat", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ messages: chatHistory })
        });

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || "Something went wrong.");
        }

        const reply = data.message?.content ?? data.reply;

        if (typeof reply !== "string" || !reply.trim()) {
            console.error("Empty or invalid AI response:", data);
            throw new Error(
                "Nuzlocke Mate did not return a valid reply. Please check the backend."
            );
        }

        const emotion = typeof data.emotion === "string" ? data.emotion : "neutral";

        addMessage(reply, "assistant");
        chatHistory.push({
            role: "assistant",
            content: reply
        });
        status.textContent = "";

        callAvatar("speak", reply, emotion);
    } catch (error) {
        status.textContent = error.message;
        callAvatar("showError");
    } finally {
        callAvatar("settle");
        button.disabled = false;
        input.focus();
    }
});