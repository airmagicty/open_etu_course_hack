// ==UserScript==
// @name         Open edX InVideoQuiz — Navigator PRO v4.7 (Quiz + Video)
// @author       airmagicty
// @namespace    https://example.local/
// @version      4.7.0
// @description  Навигация Open edX, запуск видео и перемотка с вопросами InVideoQuiz и без них
// @match        *://*/*
// @grant        none
// ==/UserScript==

(async () => {
    'use strict';

    const CONFIG = {
        panelId: 'quiz-audit-panel-pro',
        videoSearchTimeout: 5000,
        seekOffset: 0,
        stopOnFirstCorrect: true,
        debug: true,
        // За сколько секунд до конца видео прыгать при "Финале"
        finalJumpSeconds: 2,
    };

    const log = {
        info: (...args) => console.log('%c[QuizNavigator]', 'color:#ffd93d;font-weight:bold', ...args),
        success: (...args) => console.log('%c[QuizNavigator] ✅ SUCCESS', 'color:#4ade80;font-weight:bold', ...args),
        fail: (...args) => console.log('%c[QuizNavigator] ❌ FAIL', 'color:#f87171;font-weight:bold', ...args),
        warn: (...args) => console.warn('%c[QuizNavigator] ⚠️', 'color:#fbbf24;font-weight:bold', ...args),
        debug: (...args) => { if (CONFIG.debug) console.log('%c[QuizNavigator] 🐛', 'color:#60a5fa', ...args); },
    };

    const playerSelector = '.video[id^="video_"], .xblock-student_view-video .video';
    if (location.hostname !== 'open.etu.ru' && !window.InVideoQuizXBlock &&
        !document.querySelector('.xblock, .course-wrapper')) return;
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const deadline = Date.now() + CONFIG.videoSearchTimeout;
    let config;
    // В обычном Video XBlock нет InVideoQuiz. Дождёмся также поздней загрузки заданий.
    do {
        config = window.InVideoQuizXBlock?.config;
        const ids = Object.values(config || {}).flatMap(markers => Object.values(markers));
        if (ids.length && ids.every(id => getProblem({ problemId: id }))) break;
        if (!ids.length && document.querySelector(playerSelector) &&
            !document.querySelector('.xblock-student_view-invideoquiz, [data-problem-id]')) break;
        await delay(200);
    } while (Date.now() < deadline);
    config = window.InVideoQuizXBlock?.config || {};
    if (!Object.keys(config).length && !document.querySelector(playerSelector)) return;

    const questions = [];
    let currentQuestionIndex = 0;

    // Новое состояние: мы уже выполнили "финальный" прыжок к концу видео
    let isAtVideoEnd = false;

    // ---------------------------------------------------------
    // Извлекаем вопросы и определяем их тип
    // ---------------------------------------------------------

    for (const [videoOrder, [videoId, markers]] of Array.from(Object.entries(config).entries())) {
        for (const [markerOrder, [time, problemId]] of Array.from(Object.entries(markers).entries())) {
            const problem = document.querySelector(`[data-problem-id*="${problemId}"]`);
            if (!problem) {
                log.warn(`Не найден problem ${problemId}`);
                continue;
            }

            const legend = problem.querySelector('legend');
            const radioInputs = problem.querySelectorAll('input[type="radio"]');
            const checkboxInputs = problem.querySelectorAll('input[type="checkbox"]');

            let questionType = 'unknown';
            let inputs = [];

            if (radioInputs.length > 0) {
                questionType = 'radio';
                inputs = [...radioInputs];
            } else if (checkboxInputs.length > 0) {
                questionType = 'checkbox';
                inputs = [...checkboxInputs];
            }

            const options = inputs.map(input => {
                const label = problem.querySelector(`label[for="${CSS.escape(input.id)}"]`);
                return {
                    value: input.value,
                    text: label ? label.textContent.trim() : input.parentElement?.textContent.trim() || '',
                };
            });

            questions.push({
                videoId,
                videoOrder: Number(videoOrder),
                markerOrder: Number(markerOrder),
                time: Number(time),
                problemId,
                question: legend?.textContent.trim() || 'Без названия',
                options,
                element: problem,
                questionType: questionType,
                bruteState: {
                    isRunning: false,
                    results: [],
                    foundCorrect: false,
                    correctCombinations: [],
                    allCombinations: [],
                    radioOrder: null,
                }
            });
        }
    }

    questions.sort((a, b) => {
        if (a.videoOrder !== b.videoOrder) return a.videoOrder - b.videoOrder;
        if (a.time !== b.time) return a.time - b.time;
        return a.markerOrder - b.markerOrder;
    });

    // Генерируем комбинации для checkbox-вопросов
    questions.forEach(q => {
        if (q.questionType === 'checkbox') {
            const n = q.options.length;
            const combinations = [];
            for (let k = 1; k <= n; k++) {
                const generate = (start, current) => {
                    if (current.length === k) {
                        combinations.push([...current]);
                        return;
                    }
                    for (let i = start; i < n; i++) {
                        current.push(i);
                        generate(i + 1, current);
                        current.pop();
                    }
                };
                generate(0, []);
            }
            q.bruteState.allCombinations = combinations;
            log.debug(`Вопрос "${q.question}" (checkbox): сгенерировано ${combinations.length} комбинаций`);
        }
    });

    // Порядок обхода для radio: 2-й, 1-й, 3-й, 4-й...
    questions.forEach(q => {
        if (q.questionType === 'radio') {
            const n = q.options.length;
            const order = [];
            if (n >= 2) order.push(1);
            if (n >= 1) order.push(0);
            for (let i = 2; i < n; i++) order.push(i);
            q.bruteState.radioOrder = order;
            log.debug(`Вопрос "${q.question}" (radio): порядок обхода = [${order.join(', ')}]`);
        }
    });

    log.info('Найдено вопросов:', questions.length);
    questions.forEach((q, i) => log.debug(`  ${i + 1}. [${q.questionType}] ${q.question} (${q.options.length} опций)`));

    // ---------------------------------------------------------
    // Вспомогательные функции
    // ---------------------------------------------------------

    function getVideoElements() {
        return [...document.querySelectorAll('video')];
    }

    function getVideoForQuestion(question) {
        const videos = getVideoElements();
        const player = document.getElementById('video_' + question.videoId);
        if (player) return player.querySelector('video');
        if (videos.length === 1) return videos[0];
        const block = document.querySelector(`[data-videoid="${question.videoId}"]`);
        if (block) {
            const parent = block.closest('.xblock-student_view-invideoquiz');
            if (parent) {
                const video = parent.querySelector('video');
                if (video) return video;
            }
        }
        return videos[question.videoOrder] || null;
    }

    function getProblem(question) {
        return document.querySelector(`[data-problem-id*="${question.problemId}"]`);
    }

    function scrollToProblem(problem) {
        if (!problem) return;
        problem.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    function showProblem(problem) {
        if (!problem) return;
        problem.hidden = false;
        problem.style.removeProperty('display');
        problem.style.removeProperty('visibility');
        let parent = problem.parentElement;
        for (let i = 0; i < 5 && parent; i++) {
            if (parent.hidden) parent.hidden = false;
            parent = parent.parentElement;
        }
        problem.classList.add('quiz-navigator-active');
    }

    let actionId = 0;
    async function playVideo(player, target = null) {
        const id = ++actionId;
        const status = document.getElementById('quiz-video-status');
        status.textContent = 'Запуск видео…';
        const expires = Date.now() + CONFIG.videoSearchTimeout;
        try {
            if (!player) throw new Error('Плеер не найден');
            const media = () => player.matches('video') ? player : player.querySelector('video');
            let video = media();
            if (!video || video.paused || video.ended) {
                const button = player.querySelector('.video_control.play:not(:disabled):not([aria-disabled="true"])')
                    || player.querySelector('.btn-play:not([aria-hidden="true"])');
                button?.click();
                video = media();
            }
            while (!video && Date.now() < expires) {
                await delay(100);
                if (id !== actionId) return false;
                video = media();
            }
            if (!video) throw new Error('Плеер не создал элемент video');

            // play() вызывается в обработчике клика, до ожидания метаданных HLS.
            let playError;
            if (video.paused || video.ended) {
                video.play()?.catch(error => { playError = error; });
            }
            while (video.readyState < 1 || (target === 'end' && !Number.isFinite(video.duration))) {
                if (video.error) throw new Error('Ошибка загрузки видео');
                if (playError) throw playError;
                if (Date.now() >= expires) throw new Error('Не удалось дождаться метаданных видео');
                await delay(100);
                if (id !== actionId) return false;
            }
            if (target !== null) {
                const seconds = target === 'end' ? video.duration - CONFIG.finalJumpSeconds : target;
                const limit = Number.isFinite(video.duration) ? video.duration : Infinity;
                video.currentTime = Math.max(0, Math.min(seconds, limit));
            }
            while (video.paused || video.seeking || video.ended) {
                if (playError) throw playError;
                if (video.error || Date.now() >= expires) throw new Error('Запуск или перемотка не подтверждены');
                await delay(100);
                if (id !== actionId) return false;
            }
            status.textContent = '';
            return true;
        } catch (error) {
            log.warn('Ошибка плеера:', error);
            status.textContent = error.name === 'NotAllowedError'
                ? 'Браузер заблокировал запуск. Нажмите ▶ на самом видео.'
                : error.message + '. Повторите попытку.';
            return false;
        }
    }

    function questionPlayer(q) {
        const video = getVideoForQuestion(q);
        return document.getElementById('video_' + q.videoId) || video?.closest('.video') || video;
    }

    // ---------------------------------------------------------
    // Выбор вариантов
    // ---------------------------------------------------------

    function selectOption(problem, optionIndex) {
        const inputs = problem.querySelectorAll('input[type="radio"]');
        if (inputs[optionIndex]) {
            inputs[optionIndex].checked = true;
            inputs[optionIndex].dispatchEvent(new Event('change', { bubbles: true }));
            inputs[optionIndex].dispatchEvent(new Event('click', { bubbles: true }));
            return true;
        }
        return false;
    }

    function selectCombination(problem, indices) {
        const inputs = problem.querySelectorAll('input[type="checkbox"]');
        inputs.forEach(input => {
            if (input.checked) {
                input.checked = false;
                input.dispatchEvent(new Event('change', { bubbles: true }));
            }
        });
        indices.forEach(index => {
            if (inputs[index]) {
                inputs[index].checked = true;
                inputs[index].dispatchEvent(new Event('change', { bubbles: true }));
                inputs[index].dispatchEvent(new Event('click', { bubbles: true }));
            }
        });
        return true;
    }

    function submitAnswer(problem) {
        const submitBtn = problem.querySelector('.submit-attempt-container .submit');
        if (submitBtn && !submitBtn.disabled) {
            submitBtn.click();
            return true;
        }
        return false;
    }

    function checkResult(problem) {
        const correct = problem.querySelector('.status.correct, .correct, .is-correct');
        const incorrect = problem.querySelector('.status.incorrect, .incorrect, .is-incorrect');
        if (correct) return 'correct';
        if (incorrect) return 'incorrect';
        return 'unknown';
    }

    function clearHighlight(problem) {
        if (!problem) return;
        problem.classList.remove('quiz-navigator-highlight', 'quiz-navigator-correct', 'quiz-navigator-incorrect');
        problem.querySelectorAll('.quiz-navigator-label').forEach(el => el.remove());
        problem.querySelectorAll('label').forEach(lbl => {
            lbl.style.removeProperty('background');
            lbl.style.removeProperty('border-left');
            lbl.style.removeProperty('padding-left');
        });
    }

    function addResultLabel(problem, html, isCorrect) {
        const label = document.createElement('div');
        label.className = 'quiz-navigator-label';
        label.style.cssText = `
            margin-top: 12px;
            padding: 10px 14px;
            border-radius: 6px;
            font-weight: bold;
            font-size: 14px;
            background: ${isCorrect ? 'rgba(34, 197, 94, 0.15)' : 'rgba(239, 68, 68, 0.15)'};
            border-left: 4px solid ${isCorrect ? '#22c55e' : '#ef4444'};
            color: ${isCorrect ? '#4ade80' : '#f87171'};
            white-space: pre-line;
        `;
        label.innerHTML = html;
        problem.appendChild(label);
    }

    function highlightCorrectOptions(problem, question, indices) {
        const selector = question.questionType === 'radio' ? 'input[type="radio"]' : 'input[type="checkbox"]';
        const inputs = problem.querySelectorAll(selector);
        indices.forEach(idx => {
            const input = inputs[idx];
            if (!input) return;
            const label = problem.querySelector(`label[for="${CSS.escape(input.id)}"]`);
            if (label) {
                label.style.background = 'rgba(34, 197, 94, 0.25)';
                label.style.borderLeft = '4px solid #22c55e';
                label.style.paddingLeft = '8px';
                label.style.borderRadius = '4px';
            }
        });
    }

    // ---------------------------------------------------------
    // Перебор вариантов
    // ---------------------------------------------------------

    async function bruteForceQuestion(question) {
        if (question.bruteState.isRunning) {
            log.warn('Перебор уже выполняется для этого вопроса');
            return;
        }

        question.bruteState.isRunning = true;
        question.bruteState.results = [];
        question.bruteState.foundCorrect = false;
        question.bruteState.correctCombinations = [];

        const problem = getProblem(question);
        if (!problem) {
            log.fail('Problem не найден в DOM');
            question.bruteState.isRunning = false;
            return;
        }

        clearHighlight(problem);
        showProblem(problem);
        scrollToProblem(problem);
        updatePanel();

        log.info(`━━━ Начинаем перебор ━━━`);
        log.info(`Вопрос: "${question.question}"`);
        log.info(`Тип: ${question.questionType}, опций: ${question.options.length}`);

        if (question.questionType === 'radio') {
            const total = question.options.length;
            const order = question.bruteState.radioOrder
                || Array.from({ length: total }, (_, i) => i);

            for (let step = 0; step < order.length; step++) {
                const i = order[step];
                log.info(`Проверка варианта ${i + 1}/${total} (шаг ${step + 1}/${order.length}): "${question.options[i].text}"`);

                selectOption(problem, i);
                submitAnswer(problem);
                await new Promise(r => setTimeout(r, 900));

                const result = checkResult(problem);
                question.bruteState.results.push({ optionIndex: i, result });

                if (result === 'correct') {
                    log.success(`Вариант ${i + 1} — ПРАВИЛЬНЫЙ!`);
                    question.bruteState.foundCorrect = true;
                    question.bruteState.correctCombinations.push([i]);
                    problem.classList.add('quiz-navigator-correct');
                    highlightCorrectOptions(problem, question, [i]);
                    addResultLabel(
                        problem,
                        `✅ ПРАВИЛЬНЫЙ ОТВЕТ: вариант ${i + 1}\n${question.options[i].text}`,
                        true
                    );
                    if (CONFIG.stopOnFirstCorrect) {
                        log.info('Останавливаем перебор (найден правильный ответ)');
                        break;
                    }
                } else if (result === 'incorrect') {
                    log.fail(`Вариант ${i + 1} — неправильный`);
                } else {
                    log.warn(`Вариант ${i + 1} — результат не определён`);
                }

                await new Promise(r => setTimeout(r, 400));
            }

        } else if (question.questionType === 'checkbox') {
            const combinations = question.bruteState.allCombinations;
            log.info(`Всего комбинаций: ${combinations.length}`);

            for (let i = 0; i < combinations.length; i++) {
                const combo = combinations[i];
                const comboText = combo.map(idx => `"${question.options[idx].text}"`).join(' + ');
                log.info(`Проверка комбинации ${i + 1}/${combinations.length}: [${combo.join(',')}] → ${comboText}`);

                selectCombination(problem, combo);
                submitAnswer(problem);
                await new Promise(r => setTimeout(r, 900));

                const result = checkResult(problem);
                question.bruteState.results.push({ combination: combo, result });

                if (result === 'correct') {
                    log.success(`Комбинация [${combo.join(',')}] — ПРАВИЛЬНАЯ! ${comboText}`);
                    question.bruteState.foundCorrect = true;
                    question.bruteState.correctCombinations.push(combo);
                    if (CONFIG.stopOnFirstCorrect) {
                        log.info('Останавливаем перебор (найдена правильная комбинация)');
                        break;
                    }
                } else if (result === 'incorrect') {
                    log.fail(`Комбинация [${combo.join(',')}] — неправильная`);
                } else {
                    log.warn(`Комбинация [${combo.join(',')}] — результат не определён`);
                }

                await new Promise(r => setTimeout(r, 400));
            }
        }

        clearHighlight(problem);

        if (question.bruteState.correctCombinations.length > 0) {
            const bestCombo = question.bruteState.correctCombinations[0];
            if (question.questionType === 'radio') {
                selectOption(problem, bestCombo[0]);
            } else {
                selectCombination(problem, bestCombo);
            }
            submitAnswer(problem);
            await new Promise(r => setTimeout(r, 900));

            problem.classList.add('quiz-navigator-correct');
            highlightCorrectOptions(problem, question, bestCombo);

            const answersText = bestCombo
                .map(idx => `• вариант ${idx + 1}: ${question.options[idx].text}`)
                .join('\n');
            addResultLabel(
                problem,
                `✅ НАЙДЕН ПРАВИЛЬНЫЙ ОТВЕТ:\n${answersText}\n\nВсего правильных комбинаций: ${question.bruteState.correctCombinations.length}`,
                true
            );
            log.success(`━━━ ИТОГ: найдено ${question.bruteState.correctCombinations.length} правильных комбинаций ━━━`);
        } else {
            problem.classList.add('quiz-navigator-incorrect');
            addResultLabel(problem, '❌ Правильные ответы НЕ найдены', false);
            log.fail(`━━━ ИТОГ: правильные ответы не найдены (проверено ${question.bruteState.results.length} вариантов) ━━━`);
        }

        question.bruteState.isRunning = false;
        updatePanel();
    }

    // ---------------------------------------------------------
    // Навигация по порядку и времени видео
    // ---------------------------------------------------------

    function isAtLastQuestion() {
        return currentQuestionIndex >= questions.length - 1;
    }

    function isAtFirstQuestion() {
        return currentQuestionIndex <= 0;
    }

    function getRelativeQuestionIndex(direction) {
        if (!questions.length) return -1;
        if (questions.length === 1) return 0;

        const currentQuestion = questions[currentQuestionIndex] || questions[0];
        const video = getVideoForQuestion(currentQuestion);
        const currentTime = video && Number.isFinite(video.currentTime)
            ? video.currentTime
            : currentQuestion.time;

        const epsilon = 0.75;
        const sameVideoIndices = questions
            .map((q, index) => ({ q, index }))
            .filter(item => item.q.videoId === currentQuestion.videoId);

        if (direction > 0) {
            const nextSameVideo = sameVideoIndices.find(item => item.q.time > currentTime + epsilon);
            if (nextSameVideo) return nextSameVideo.index;

            const nextGlobal = currentQuestionIndex + 1;
            if (nextGlobal < questions.length) return nextGlobal;

            return -1;
        }

        const previousSameVideo = [...sameVideoIndices]
            .reverse()
            .find(item => item.q.time < currentTime - epsilon);
        if (previousSameVideo) return previousSameVideo.index;

        const previousGlobal = currentQuestionIndex - 1;
        if (previousGlobal >= 0) return previousGlobal;

        return 0;
    }

    // ─── Финальный прыжок к концу видео ───
    async function jumpToVideoEnd() {
        const q = questions[currentQuestionIndex];
        if (!q) return;
        if (await playVideo(questionPlayer(q), 'end')) {
            isAtVideoEnd = true;
            updatePanel();
        }
    }

    function navigateRelative(direction, autoScroll = true) {
        if (direction < 0 && isAtFirstQuestion()) {
            goToQuestion(0, autoScroll);
            return;
        }

        if (direction > 0) {
            // На последнем вопросе: если ещё не финализировали — прыгаем к концу видео.
            if (isAtLastQuestion()) {
                if (!isAtVideoEnd) {
                    jumpToVideoEnd();
                }
                return;
            }
        }

        const index = getRelativeQuestionIndex(direction);
        if (index >= 0) goToQuestion(index, autoScroll);
    }

    // ---------------------------------------------------------
    // Переход к вопросу
    // ---------------------------------------------------------

    async function goToQuestion(index, autoScroll = true) {
        if (index < 0 || index >= questions.length) return;
        currentQuestionIndex = index;
        // Сброс финального состояния при любом переходе
        isAtVideoEnd = false;

        const question = questions[index];
        const problem = getProblem(question);
        if (!problem) {
            alert(`Вопрос ${index + 1} не найден в DOM`);
            return;
        }
        showProblem(problem);
        if (autoScroll) scrollToProblem(problem);

        await playVideo(questionPlayer(question), question.time + CONFIG.seekOffset);
        problem.classList.add('quiz-navigator-highlight');
        setTimeout(() => problem.classList.remove('quiz-navigator-highlight'), 3000);
        updatePanel();
    }

    // ---------------------------------------------------------
    // Создание панели
    // ---------------------------------------------------------

    function createVideoControls(content, players) {
        const select = document.createElement('select');
        select.style.cssText = 'width:100%;margin-bottom:10px;color:#222;background:white;';
        players.forEach((player, index) => {
            const title = player.closest('.xblock')?.querySelector('h3')?.textContent.trim();
            select.add(new Option(title || 'Видео ' + (index + 1), index));
        });
        content.appendChild(select);
        const run = target => {
            const player = players[select.selectedIndex];
            player.scrollIntoView({ behavior: 'smooth', block: 'center' });
            playVideo(player, target);
        };
        function button(label, handler) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = label;
            btn.style.cssText = 'cursor:pointer;background:#2d2d44;color:white;padding:7px;border:0;border-radius:5px;margin:3px;';
            btn.addEventListener('click', handler);
            content.appendChild(btn);
        }
        button('▶ Воспроизвести', () => run(null));
        const seconds = document.createElement('input');
        seconds.type = 'number';
        seconds.min = '0';
        seconds.value = '0';
        seconds.setAttribute('aria-label', 'Позиция в секундах');
        seconds.style.cssText = 'width:70px;color:#222;background:white;';
        content.appendChild(seconds);
        button('Перейти (с)', () => {
            if (seconds.value !== '' && seconds.reportValidity()) run(seconds.valueAsNumber);
        });
        button('Финал ▶', () => run('end'));
    }

    function createPanel() {
        const players = [...document.querySelectorAll(playerSelector)];
        if (!questions.length && !players.length) return;
        const oldPanel = document.getElementById(CONFIG.panelId);
        if (oldPanel) oldPanel.remove();

        const panel = document.createElement('div');
        panel.id = CONFIG.panelId;
        Object.assign(panel.style, {
            position: 'fixed', bottom: '20px', left: '20px', width: '500px',
            maxHeight: '75vh', overflowY: 'auto', zIndex: '999999',
            background: '#1a1a2e', color: '#eee', padding: '16px',
            border: '2px solid #2d2d44', borderRadius: '12px',
            boxShadow: '0 10px 40px rgba(0,0,0,.6)', fontFamily: 'Arial, sans-serif',
            fontSize: '13px', transition: 'all 0.3s ease'
        });

        const header = document.createElement('div');
        header.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <div style="display:flex;align-items:center;gap:8px;min-width:0;">
                    <strong style="font-size:15px;color:#ffd93d;white-space:nowrap;">🎯 Navigator PRO</strong>
                    <span style="font-size:11px;color:#bbb;white-space:nowrap;">${questions.length ? questions.length + ' вопросов' : 'Видео без вопросов'}</span>
                </div>

                <div style="display:flex;align-items:center;gap:5px;">
                    <div id="quiz-nav-compact-controls" style="display:flex;gap:4px;">
                        <button id="quiz-nav-compact-prev" title="К первому вопросу"
                            style="cursor:pointer;border:0;background:#2d2d44;color:#eee;border-radius:5px;padding:4px 7px;font-size:11px;font-weight:bold;">◀ К первому</button>
                        <button id="quiz-nav-compact-next" title="Следующий вопрос"
                            style="cursor:pointer;border:0;background:#2d2d44;color:#eee;border-radius:5px;padding:4px 7px;font-size:11px;font-weight:bold;">След ▶</button>
                        <button id="quiz-nav-compact-brute" title="Перебор вариантов"
                            style="cursor:pointer;border:0;background:#dc2626;color:#fff;border-radius:5px;padding:4px 7px;font-size:11px;font-weight:bold;">🔍 Перебор</button>
                    </div>

                    <button id="quiz-nav-collapse" title="Развернуть панель"
                        style="cursor:pointer;border:0;background:#2d2d44;color:#eee;border-radius:5px;padding:4px 9px;font-size:14px;">+</button>
                    <button id="quiz-nav-close" title="Закрыть панель"
                        style="cursor:pointer;border:0;background:#2d2d44;color:#eee;border-radius:5px;padding:4px 9px;font-size:14px;">×</button>
                </div>
            </div>
        `;
        panel.appendChild(header);

        const status = document.createElement('div');
        status.id = 'quiz-video-status';
        status.setAttribute('role', 'status');
        status.style.color = '#ffd93d';
        panel.appendChild(status);

        const content = document.createElement('div');
        content.id = 'quiz-nav-content';
        panel.appendChild(content);

        let isCollapsed = questions.length > 0;
        content.style.display = 'none';
        panel.style.width = 'auto';
        panel.style.maxWidth = 'calc(100vw - 40px)';
        panel.style.padding = '8px 10px';

        const collapseBtn = header.querySelector('#quiz-nav-collapse');
        const compactControls = header.querySelector('#quiz-nav-compact-controls');

        const updateCollapseState = () => {
            content.style.display = isCollapsed ? 'none' : 'block';
            compactControls.style.display = isCollapsed && questions.length ? 'flex' : 'none';
            collapseBtn.textContent = isCollapsed ? '+' : '−';
            collapseBtn.title = isCollapsed ? 'Развернуть панель' : 'Свернуть панель';
            panel.style.width = isCollapsed ? 'auto' : '500px';
            panel.style.padding = isCollapsed ? '8px 10px' : '16px';
        };

        collapseBtn.addEventListener('click', () => {
            isCollapsed = !isCollapsed;
            updateCollapseState();
        });

        header.querySelector('#quiz-nav-compact-prev').addEventListener('click', () => {
            navigateRelative(-1, true);
        });

        header.querySelector('#quiz-nav-compact-next').addEventListener('click', () => {
            navigateRelative(1, true);
        });

        header.querySelector('#quiz-nav-compact-brute').addEventListener('click', () => {
            const q = questions[currentQuestionIndex];
            if (q && !q.bruteState.isRunning) bruteForceQuestion(q);
        });

        header.querySelector('#quiz-nav-close').addEventListener('click', () => panel.style.display = 'none');

        updateCollapseState();
        document.body.appendChild(panel);
        if (questions.length) updatePanel();
        else createVideoControls(content, players);
    }

    // ---------------------------------------------------------
    // Обновление подписей и доступности кнопок навигации
    // ---------------------------------------------------------

    function updateNavigationLabels() {
        const atFirst = isAtFirstQuestion();
        const atLast = isAtLastQuestion();

        // ── Компактная кнопка "Предыдущий" ──
        const compactPrev = document.getElementById('quiz-nav-compact-prev');
        if (compactPrev) {
            compactPrev.textContent = atFirst ? '◀ К первому' : '◀ Пред';
            compactPrev.title = atFirst ? 'Открыть первый вопрос' : 'Предыдущий вопрос';
            compactPrev.style.background = '#2d2d44';
            compactPrev.style.cursor = 'pointer';
            compactPrev.style.opacity = '1';
            compactPrev.disabled = false;
        }

        // ── Компактная кнопка "Следующий" / "Финал" / "Конец" ──
        const compactNext = document.getElementById('quiz-nav-compact-next');
        if (compactNext) {
            if (!atLast) {
                compactNext.textContent = 'След ▶';
                compactNext.title = 'Следующий вопрос';
                compactNext.style.background = '#2d2d44';
                compactNext.style.cursor = 'pointer';
                compactNext.style.opacity = '1';
                compactNext.disabled = false;
            } else if (!isAtVideoEnd) {
                compactNext.textContent = '⏭ Финал';
                compactNext.title = 'Перейти к концу видео (предпоследняя секунда)';
                compactNext.style.background = '#0ea5e9';
                compactNext.style.cursor = 'pointer';
                compactNext.style.opacity = '1';
                compactNext.disabled = false;
            } else {
                compactNext.textContent = '⏭ Конец';
                compactNext.title = 'Видео завершено';
                compactNext.style.background = '#374151';
                compactNext.style.cursor = 'default';
                compactNext.style.opacity = '0.6';
                compactNext.disabled = true;
            }
        }

        // ── Полная кнопка "Предыдущий" ──
        const fullPrev = document.getElementById('quiz-nav-full-prev');
        if (fullPrev) {
            fullPrev.textContent = atFirst ? '◀ К первому' : '◀ Предыдущий';
            fullPrev.title = atFirst ? 'Открыть первый вопрос' : 'Предыдущий вопрос';
        }

        // ── Полная кнопка "Следующий" / "Финал" / "Конец" ──
        const fullNext = document.getElementById('quiz-nav-full-next');
        if (fullNext) {
            if (!atLast) {
                fullNext.textContent = 'Следующий ▶';
                fullNext.title = 'Следующий вопрос';
                fullNext.disabled = false;
                fullNext.style.cursor = 'pointer';
                fullNext.style.opacity = '1';
                fullNext.style.background = '#2d2d44';
            } else if (!isAtVideoEnd) {
                fullNext.textContent = '⏭ Финал';
                fullNext.title = 'Перейти к концу видео (предпоследняя секунда)';
                fullNext.disabled = false;
                fullNext.style.cursor = 'pointer';
                fullNext.style.opacity = '1';
                fullNext.style.background = '#0ea5e9';
            } else {
                fullNext.textContent = '⏭ Конец';
                fullNext.title = 'Видео завершено';
                fullNext.disabled = true;
                fullNext.style.cursor = 'default';
                fullNext.style.opacity = '0.6';
                fullNext.style.background = '#374151';
            }
        }
    }

    // ---------------------------------------------------------
    // Обновление панели
    // ---------------------------------------------------------

    function updatePanel() {
        const panel = document.getElementById(CONFIG.panelId);
        if (!panel) return;
        const content = panel.querySelector('#quiz-nav-content');
        if (!content) return;

        updateNavigationLabels();
        content.innerHTML = '';

        const infoBar = document.createElement('div');
        infoBar.style.cssText = `display: flex; gap: 8px; margin-bottom: 10px; padding: 6px 10px; background: #16213e; border-radius: 6px; font-size: 11px; color: #888; align-items: center;`;
        infoBar.innerHTML = `<span>Стоп после 1-го успеха: <b style="color:#4ade80;">${CONFIG.stopOnFirstCorrect ? 'ДА' : 'НЕТ'}</b></span>`;
        const playBtn = document.createElement('button');
        playBtn.textContent = '▶ Воспроизвести';
        playBtn.addEventListener('click', () => playVideo(questionPlayer(questions[currentQuestionIndex])));
        infoBar.appendChild(playBtn);
        content.appendChild(infoBar);

        const nav = document.createElement('div');
        nav.style.cssText = `display: flex; gap: 8px; margin-bottom: 12px; flex-wrap: wrap;`;

        const prevBtn = document.createElement('button');
        prevBtn.id = 'quiz-nav-full-prev';
        prevBtn.textContent = isAtFirstQuestion() ? '◀ К первому' : '◀ Предыдущий';
        prevBtn.style.cssText = `cursor: pointer; border: 0; padding: 6px 12px; border-radius: 5px; background: #2d2d44; color: #eee; font-weight: bold;`;
        prevBtn.addEventListener('click', () => navigateRelative(-1, true));
        nav.appendChild(prevBtn);

        const nextBtn = document.createElement('button');
        nextBtn.id = 'quiz-nav-full-next';
        if (!isAtLastQuestion()) {
            nextBtn.textContent = 'Следующий ▶';
            nextBtn.disabled = false;
            nextBtn.style.cssText = `cursor: pointer; border: 0; padding: 6px 12px; border-radius: 5px; background: #2d2d44; color: #eee; font-weight: bold;`;
        } else if (!isAtVideoEnd) {
            nextBtn.textContent = '⏭ Финал';
            nextBtn.disabled = false;
            nextBtn.style.cssText = `cursor: pointer; border: 0; padding: 6px 12px; border-radius: 5px; background: #0ea5e9; color: #fff; font-weight: bold;`;
        } else {
            nextBtn.textContent = '⏭ Конец';
            nextBtn.disabled = true;
            nextBtn.style.cssText = `cursor: default; border: 0; padding: 6px 12px; border-radius: 5px; background: #374151; color: #eee; font-weight: bold; opacity: 0.6;`;
        }
        nextBtn.addEventListener('click', () => navigateRelative(1, true));
        nav.appendChild(nextBtn);

        const clearBtn = document.createElement('button');
        clearBtn.textContent = '🧹 Сброс';
        clearBtn.style.cssText = `cursor: pointer; border: 0; padding: 6px 12px; border-radius: 5px; background: #374151; color: #eee;`;
        clearBtn.addEventListener('click', () => {
            const q = questions[currentQuestionIndex];
            const p = getProblem(q);
            if (p) clearHighlight(p);
            q.bruteState.results = [];
            q.bruteState.correctCombinations = [];
            q.bruteState.foundCorrect = false;
            updatePanel();
        });
        nav.appendChild(clearBtn);

        content.appendChild(nav);

        if (questions.length > 0) {
            const q = questions[currentQuestionIndex];
            const item = document.createElement('div');
            item.style.cssText = `border: 1px solid #2d2d44; border-radius: 8px; padding: 12px; margin-bottom: 10px; background: #16213e;`;

            const info = document.createElement('div');
            info.style.cssText = `display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;`;
            const timeLabel = document.createElement('span');
            const typeColor = q.questionType === 'checkbox' ? '#a78bfa' : '#60a5fa';
            timeLabel.innerHTML = `⏱ ${formatTime(q.time)} <span style="color:${typeColor};font-size:11px;">[${q.questionType.toUpperCase()}]</span>`;
            timeLabel.style.cssText = `color: #ffd93d; font-weight: bold;`;
            info.appendChild(timeLabel);
            const indexLabel = document.createElement('span');
            indexLabel.textContent = `${currentQuestionIndex + 1}/${questions.length}`;
            indexLabel.style.cssText = `color: #888; font-size: 12px;`;
            info.appendChild(indexLabel);
            item.appendChild(info);

            const title = document.createElement('div');
            title.textContent = q.question;
            title.style.cssText = `font-weight: bold; color: #fff; margin-bottom: 8px; font-size: 14px;`;
            item.appendChild(title);

            const opts = document.createElement('div');
            opts.style.cssText = `margin-bottom: 8px; font-size: 12px; color: #ccc;`;
            const correctIndices = q.bruteState.correctCombinations.length > 0
                ? q.bruteState.correctCombinations[0]
                : [];
            q.options.forEach((opt, idx) => {
                const optDiv = document.createElement('div');
                const isCorrect = correctIndices.includes(idx);
                optDiv.textContent = `${isCorrect ? '✅' : '⬜'} ${idx + 1}. ${opt.text}`;
                optDiv.style.cssText = `padding: 3px 6px; color: ${isCorrect ? '#4ade80' : '#ccc'}; ${isCorrect ? 'background: rgba(34,197,94,0.1); border-radius:3px;' : ''}`;
                opts.appendChild(optDiv);
            });
            item.appendChild(opts);

            const status = document.createElement('div');
            status.style.cssText = `font-size: 12px; margin-bottom: 8px; padding: 6px 8px; border-radius: 4px;`;
            if (q.bruteState.isRunning) {
                status.textContent = `⏳ Перебор выполняется... (${q.bruteState.results.length} проверено)`;
                status.style.background = 'rgba(255, 217, 61, 0.15)';
                status.style.color = '#ffd93d';
            } else if (q.bruteState.foundCorrect) {
                status.textContent = `✅ УСПЕХ: найдено ${q.bruteState.correctCombinations.length} правильных комбинаций (проверено ${q.bruteState.results.length})`;
                status.style.background = 'rgba(34, 197, 94, 0.15)';
                status.style.color = '#4ade80';
            } else if (q.bruteState.results.length > 0) {
                status.textContent = `❌ НЕУДАЧА: правильных ответов не найдено (проверено ${q.bruteState.results.length})`;
                status.style.background = 'rgba(239, 68, 68, 0.15)';
                status.style.color = '#f87171';
            } else {
                status.textContent = '⏳ Ожидает перебора';
                status.style.color = '#888';
            }
            item.appendChild(status);

            const actions = document.createElement('div');
            actions.style.cssText = `display: flex; gap: 6px; flex-wrap: wrap;`;

            const bruteBtn = document.createElement('button');
            bruteBtn.textContent = q.bruteState.isRunning ? '⏳ Перебор...' : '🔍 Перебор вариантов';
            bruteBtn.style.cssText = `cursor: ${q.bruteState.isRunning ? 'default' : 'pointer'}; border: 0; padding: 6px 12px; border-radius: 5px; background: ${q.bruteState.isRunning ? '#374151' : '#dc2626'}; color: #fff; font-weight: bold; opacity: ${q.bruteState.isRunning ? '0.6' : '1'};`;
            bruteBtn.disabled = q.bruteState.isRunning;
            bruteBtn.addEventListener('click', () => { if (!q.bruteState.isRunning) bruteForceQuestion(q); });
            actions.appendChild(bruteBtn);

            const goBtn = document.createElement('button');
            goBtn.textContent = '▶ Перейти';
            goBtn.style.cssText = `cursor: pointer; border: 0; padding: 6px 12px; border-radius: 5px; background: #2563eb; color: #fff; font-weight: bold;`;
            goBtn.addEventListener('click', () => goToQuestion(currentQuestionIndex, true));
            actions.appendChild(goBtn);

            const showBtn = document.createElement('button');
            showBtn.textContent = '👁 Показать';
            showBtn.style.cssText = `cursor: pointer; border: 0; padding: 6px 12px; border-radius: 5px; background: #374151; color: #eee;`;
            showBtn.addEventListener('click', () => { const p = getProblem(q); if (p) { showProblem(p); scrollToProblem(p); } });
            actions.appendChild(showBtn);

            item.appendChild(actions);
            content.appendChild(item);
        }

        const allList = document.createElement('div');
        allList.style.cssText = `margin-top: 10px; border-top: 1px solid #2d2d44; padding-top: 10px; max-height: 200px; overflow-y: auto;`;
        const allTitle = document.createElement('div');
        allTitle.textContent = '📋 Все вопросы:';
        allTitle.style.cssText = `font-size: 12px; color: #888; margin-bottom: 6px;`;
        allList.appendChild(allTitle);

        questions.forEach((q, idx) => {
            const item = document.createElement('div');
            item.style.cssText = `display: flex; justify-content: space-between; align-items: center; padding: 4px 6px; cursor: pointer; border-radius: 4px; font-size: 12px; color: ${idx === currentQuestionIndex ? '#ffd93d' : '#aaa'}; background: ${idx === currentQuestionIndex ? 'rgba(255, 217, 61, 0.1)' : 'transparent'};`;
            item.addEventListener('click', () => goToQuestion(idx, true));

            const timeSpan = document.createElement('span');
            timeSpan.textContent = formatTime(q.time);
            timeSpan.style.cssText = `color: #666; font-family: monospace;`;
            item.appendChild(timeSpan);

            const titleSpan = document.createElement('span');
            const shortTitle = q.question.length > 30 ? q.question.slice(0, 30) + '...' : q.question;
            titleSpan.textContent = shortTitle;
            titleSpan.style.cssText = `flex: 1; margin: 0 8px;`;
            item.appendChild(titleSpan);

            const statusDot = document.createElement('span');
            if (q.bruteState.foundCorrect) statusDot.textContent = '✅';
            else if (q.bruteState.results.length > 0) statusDot.textContent = '❌';
            else statusDot.textContent = '⏳';
            statusDot.style.cssText = `font-size: 10px;`;
            item.appendChild(statusDot);

            allList.appendChild(item);
        });
        content.appendChild(allList);
    }

    function formatTime(seconds) {
        seconds = Math.floor(seconds);
        const minutes = Math.floor(seconds / 60);
        const sec = seconds % 60;
        return `${String(minutes).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    }

    const style = document.createElement('style');
    style.textContent = `
        .quiz-navigator-active { outline: 3px solid rgba(255, 217, 61, .6) !important; transition: outline 0.3s ease; }
        .quiz-navigator-highlight { animation: quizNavigatorPulse .7s ease-in-out 4; }
        .quiz-navigator-correct { outline: 3px solid #22c55e !important; box-shadow: 0 0 20px rgba(34, 197, 94, .3); }
        .quiz-navigator-incorrect { outline: 3px solid #ef4444 !important; box-shadow: 0 0 20px rgba(239, 68, 68, .2); }
        @keyframes quizNavigatorPulse { 0% { box-shadow: 0 0 0 rgba(255, 217, 61, 0); } 50% { box-shadow: 0 0 30px rgba(255, 217, 61, .6); } 100% { box-shadow: 0 0 0 rgba(255, 217, 61, 0); } }
        #quiz-nav-content::-webkit-scrollbar { width: 4px; }
        #quiz-nav-content::-webkit-scrollbar-track { background: #1a1a2e; }
        #quiz-nav-content::-webkit-scrollbar-thumb { background: #2d2d44; border-radius: 2px; }
    `;
    document.head.appendChild(style);

    createPanel();
})();
