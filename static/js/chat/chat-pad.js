// The landing page's cipher sheet: fresh hex groups on each visit, a few of them lit in a colour
// palette picked fresh each visit, and the headline resolving out of the cipher once.
// Purely decorative: without this file the headline simply stands alone.
(function () {
    const HEX = '0123456789abcdef';
    const byte = () => Math.floor(Math.random() * 256);
    const hex = () => HEX[byte() & 15];
    const group = () => Array.from({ length: 4 }, hex).join('');
    let cipherTimer = null;

    // A palette per visit: three hues spread round the wheel from a random start, never the
    // orange-brown band (it reads as rust on black). Each lit group takes one, a little off.
    const wrap = (h) => ((h % 360) + 360) % 360;
    const cool = (h) => (wrap(h) >= 15 && wrap(h) < 75 ? wrap(h) + 150 : wrap(h));
    const start = (byte() * 360) / 256;
    const palette = [0, 110 + (byte() % 40), 230 + (byte() % 40)].map((d) => cool(start + d));
    const pad = document.querySelector('.pad');
    if (pad) pad.style.setProperty('--pad-accent', `hsl(${palette[0].toFixed(0)} 85% 64%)`);
    const tint = () => {
        const h = cool(palette[byte() % 3] + (byte() % 30) - 15);
        return `hsl(${h.toFixed(0)} ${72 + (byte() % 20)}% ${58 + (byte() % 12)}%)`;
    };

    document.querySelectorAll('[data-groups]').forEach((el) => {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < Number(el.dataset.groups); i++) {
            const g = group();
            if (byte() < 16) {
                const mark = document.createElement('i');
                mark.textContent = g;
                mark.style.color = tint();
                frag.append(mark);
            } else {
                frag.append(g);
            }
            frag.append(' ');
        }
        el.append(frag);
    });

    // While a reply is arriving, it ends in ciphertext that resolves as the text catches up.
    // It is the only waiting sign, so it keeps changing even with reduced motion: nothing moves,
    // the bytes change in place, and frozen bytes read as a stuck page (Linux and Windows report
    // reduced motion whenever desktop animations are off).
    const updateCipherTail = () => {
        const tail = document.querySelector('.cipher-tail');
        if (typeof isGeneratingResponse === 'undefined' || !isGeneratingResponse) {
            if (cipherTimer !== null) {
                clearInterval(cipherTimer);
                cipherTimer = null;
            }
            if (tail) tail.remove();
            return;
        }
        const replies = document.querySelectorAll('.message.assistant-message');
        const reply = replies[replies.length - 1];
        if (!reply) return;
        const el = tail || document.createElement('span');
        el.className = 'cipher-tail';
        el.setAttribute('aria-hidden', 'true');
        el.textContent = group() + ' ' + group() + ' ' + group() + ' ';
        if (el.parentElement !== reply) reply.append(el);
    };
    window.syncCipherTail = () => {
        if (typeof isGeneratingResponse === 'undefined' || !isGeneratingResponse) {
            updateCipherTail();
            return;
        }
        updateCipherTail();
        if (cipherTimer === null) cipherTimer = setInterval(updateCipherTail, 110);
    };
    window.syncCipherTail();

    // Each letter reserves its final width, so the changing hex can't move the
    // surrounding letters or columns. Each slot holds a vertical hex reel clipped
    // inside .pad-cipher so both the flicker (transform) and reveal (opacity) run
    // on the GPU compositor with zero layout or paint per frame.
    const words = [...document.querySelectorAll('.pad-word b')];
    const heading = words[0]?.closest('h1');
    heading?.setAttribute('aria-label', words.map((word) => word.textContent).join(' '));
    const letters = words.flatMap((word) => {
        const slots = Array.from(word.textContent, (char) => {
            if (char === ' ') return { slot: document.createTextNode(char) };
            const slot = document.createElement('span');
            slot.className = 'pad-slot';
            const letter = document.createElement('span');
            letter.className = 'pad-letter';
            letter.textContent = char;
            const cipher = document.createElement('span');
            cipher.className = 'pad-cipher';
            cipher.setAttribute('aria-hidden', 'true');
            const reel = document.createElement('span');
            reel.className = 'pad-reel';
            cipher.append(reel);
            slot.append(letter, cipher);
            return { slot, letter, cipher, reel };
        });
        word.replaceChildren(...slots.map(({ slot }) => slot));
        return slots.filter(({ cipher }) => cipher);
    });

    const STEP_MS = 38;
    const SHUFFLE_MS = 76;
    const makeReel = (count) => {
        let prev = '';
        let out = '';
        for (let i = 0; i < count; i++) {
            let g = hex();
            if (g === prev) g = HEX[(HEX.indexOf(g) + 1 + (byte() % 15)) & 15];
            prev = g;
            out += i ? '\n' + g : g;
        }
        return out;
    };

    const root = document.documentElement;
    let animations = [];
    let ready = false;
    window.playPadHeadline = function () {
        if (!ready || !letters.length) return;
        for (const anim of animations) anim.cancel();
        animations = [];

        if (typeof Element.prototype.animate !== 'function') {
            root.classList.remove('pad-loading');
            return;
        }

        const totalMs = Math.ceil((letters.length * STEP_MS) / SHUFFLE_MS) * SHUFFLE_MS;
        const reelFlips = totalMs / SHUFFLE_MS;

        letters.forEach(({ reel }, i) => {
            const flips = (i + 1) * STEP_MS > SHUFFLE_MS ? reelFlips : 1;
            reel.textContent = makeReel(flips);
        });

        // Every animation shares totalMs so no compositor layer is torn down
        // mid-decode (each teardown forces a main-thread layerize + layout).
        for (let i = 0; i < letters.length; i++) {
            const { letter, cipher, reel } = letters[i];
            const revealAt = (i + 1) * STEP_MS;
            const at = revealAt / totalMs;
            animations.push(
                letter.animate(
                    [
                        { opacity: 0, offset: 0, easing: 'steps(1, end)' },
                        { opacity: 1, offset: at },
                        { opacity: 1, offset: 1 },
                    ],
                    { duration: totalMs, fill: 'backwards' },
                ),
                cipher.animate(
                    [
                        { opacity: 1, offset: 0, easing: 'steps(1, end)' },
                        { opacity: 0, offset: at },
                        { opacity: 0, offset: 1 },
                    ],
                    { duration: totalMs, fill: 'backwards' },
                ),
            );
            if (revealAt > SHUFFLE_MS) {
                animations.push(
                    reel.animate(
                        [{ transform: 'translate3d(0, 0, 0)' }, { transform: 'translate3d(0, -100%, 0)' }],
                        { duration: totalMs, easing: `steps(${reelFlips}, end)` },
                    ),
                );
            }
        }
        root.classList.remove('pad-loading');
    };

    // Wait for both headline fonts before showing the first frame. A blocked font
    // can fall back without swapping typefaces partway through the decode.
    const fontsReady = Promise.allSettled([
        document.fonts.load('900 1em Orbitron'),
        document.fonts.load('1em "Share Tech Mono"'),
    ]);
    document.addEventListener('DOMContentLoaded', async () => {
        // Warm loads can have their fonts before the chat scripts run. Wait for
        // the saved-chat startup handlers to finish before the first reveal.
        await Promise.allSettled([fontsReady, typeof chatStore === 'undefined' ? undefined : chatStore.ready]);
        ready = true;
        // Let saved-chat startup finish switching modes and give the layout one paint.
        requestAnimationFrame(() => {
            if (letters.length && document.body.classList.contains('chat-landing')) window.playPadHeadline();
            else root.classList.remove('pad-loading');
        });
    }, { once: true });
})();
