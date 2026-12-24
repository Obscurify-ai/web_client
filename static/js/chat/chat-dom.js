// chat-dom.js — DOM element references, showdown setup, input-mode switching,
// action button (stop / new conversation), and keydown/click handlers for the
// landing + chat-mode inputs. All later modules assume this file has run and
// populated the globals declared here.

// Markdown converter using showdown
// simpleLineBreaks: a line under another stays under it (poems, addresses, line-by-line answers),
// as in other chat apps; markdown alone would run them into one paragraph.
const converter = new showdown.Converter({
    tables: true,
    strikethrough: true,
    tasklists: true,
    simpleLineBreaks: true
});
// Landing page elements
const landingSubmitButton = document.getElementById('submit-button');
const landingPromptInput = document.getElementById('prompt-input');
const landingImageInput = document.getElementById('image-input');

// Chat mode elements
const chatSubmitButton = document.getElementById('chat-submit-button');
const chatPromptInput = document.getElementById('chat-prompt-input');
const chatImageInput = document.getElementById('chat-image-input');

// Active input references (switch from landing to chat after first message)
let submitButton = landingSubmitButton;
let promptInput = landingPromptInput;
let imageInput = landingImageInput;

const modelSelect = document.getElementById('model-select');
const responseList = document.getElementById('response-list');
const actionToggle = document.getElementById('action-toggle');
const newConvIcon = document.getElementById('new-conv-icon');
const stopIcon = document.getElementById('stop-icon');
let isGeneratingResponse = false;
let currentAbortController = null;
// Concurrent background runs keyed by conversation id, and RAM-only temporary conversations.
const activeRuns = new Map();
const tempConversations = new Map();

function isConversationRunning(convId) {
    return Boolean(convId && activeRuns.has(convId));
}

function syncActiveViewControls() {
    const convId = typeof currentConversationId !== 'undefined' ? currentConversationId : null;
    const activeRun = convId ? activeRuns.get(convId) : null;
    isGeneratingResponse = Boolean(activeRun);
    currentAbortController = activeRun ? activeRun.abortController : null;
    if (landingSubmitButton) landingSubmitButton.classList.remove('loading');
    if (chatSubmitButton) chatSubmitButton.classList.toggle('loading', Boolean(activeRun));
    if (typeof submitButton !== 'undefined' && submitButton) {
        submitButton.classList.toggle('loading', Boolean(activeRun));
    }
    updateActionButton(Boolean(activeRun));
    if (typeof renderWaitingNote === 'function') renderWaitingNote(activeRun);
}

let loadInterval = null;

// Switch active input references to chat mode
function switchToChatInputs() {
    submitButton = chatSubmitButton;
    promptInput = chatPromptInput;
    imageInput = chatImageInput;

    // Re-attach image preview container to chat input
    const chatInputContainer = document.getElementById('chat-input-container');
    if (chatInputContainer && imagePreviewContainer) {
        chatInputContainer.insertBefore(imagePreviewContainer, chatPromptInput);
    }
}

// Update action button state (stop vs new conversation)
function updateActionButton(streaming) {
    if (streaming) {
        actionToggle.classList.add('streaming');
        actionToggle.title = 'Stop generating';
        newConvIcon.style.display = 'none';
        stopIcon.style.display = 'block';
    } else {
        actionToggle.classList.remove('streaming');
        actionToggle.title = 'New conversation';
        newConvIcon.style.display = 'block';
        stopIcon.style.display = 'none';
    }
    if (typeof window.syncCipherTail === 'function') window.syncCipherTail();
}

// Action button click handler
actionToggle.addEventListener('click', () => {
    if (isGeneratingResponse && currentAbortController) {
        // Stop the current stream
        currentAbortController.abort();
    } else {
        // Start a new conversation
        startNewConversation();
    }
});

function showResponseList() {
    document.getElementById('response-list').style.display = 'block';
}

function submitFromLanding() {
    const text = landingPromptInput.textContent;
    const hasDocs = typeof attachedDocs !== 'undefined' && (attachedDocs.length > 0 || docsReading.length > 0);
    if (!text && !hasDocs) return;
    // Images attached for a model that can't read them: stay put, the notice says why.
    if (typeof imagesBlockedForModel === 'function' && imagesBlockedForModel()) return;
    landingPromptInput.textContent = '';
    if (typeof enterChatMode === 'function') enterChatMode();
    switchToChatInputs();
    showResponseList();
    getGPTResult(text);
}

// Landing input handlers
landingPromptInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') {
        event.preventDefault();
        if (event.ctrlKey || event.shiftKey) {
            document.execCommand('insertHTML', false, '<br/><br/>');
        } else {
            submitFromLanding();
        }
    }
});

landingSubmitButton.addEventListener("click", submitFromLanding);

// Chat mode input handlers
chatPromptInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') {
        event.preventDefault();
        if (event.ctrlKey || event.shiftKey) {
            document.execCommand('insertHTML', false, '<br/><br/>');
        } else {
            showResponseList();
            getGPTResult();
        }
    }
});

chatSubmitButton.addEventListener("click", () => {
    showResponseList();
    getGPTResult();
});
