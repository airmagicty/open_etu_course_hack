// ==UserScript==
// @name         Open edX InVideoQuiz — Navigator PRO EXPERIMENTAL
// @author       airmagicty
// @namespace    https://example.local/
// @version      4.9.2
// @description  Навигация Open edX, запуск видео и перемотка с вопросами InVideoQuiz и без них
// @match        *://*/*
// @grant        none
// ==/UserScript==

(async function startNavigator(collapsed) {
    'use strict';
    collapsed ??= true;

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

    function isQuestionPause(video) {
        if (!video || !video.paused || video.ended) return false;
        const second = Math.floor(video.currentTime);
        return questions.some(q => Math.floor(q.time) === second &&
            getVideoForQuestion(q) === video);
    }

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
            let wasPlaying = !video.paused && !video.ended;
            if (target !== null) {
                const seconds = target === 'end' ? video.duration - CONFIG.finalJumpSeconds : target;
                const limit = Number.isFinite(video.duration) ? video.duration : Infinity;
                video.currentTime = Math.max(0, Math.min(seconds, limit));
            }
            while (video.paused || video.seeking || video.ended) {
                if (playError) throw playError;
                if (video.error || Date.now() >= expires) throw new Error('Запуск или перемотка не подтверждены');
                if (!video.paused && !video.ended) wasPlaying = true;
                // InVideoQuiz сам ставит видео на паузу, когда время доходит до вопроса.
                // Такая пауза — ожидаемый результат перехода, а не ошибка запуска.
                if (wasPlaying && isQuestionPause(video)) break;
                await delay(100);
                if (id !== actionId) return false;
            }
            status.textContent = '';
            return video;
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

    async function bruteForceQuestion(question, signal) {
        if (question.bruteState.isRunning) {
            log.warn('Перебор уже выполняется для этого вопроса');
            return;
        }

        question.bruteState.isRunning = true;
        try {
            await runAttempts(question, signal);
        } finally {
            question.bruteState.isRunning = false;
            updatePanel();
        }
    }

    async function runAttempts(question, signal) {
        question.bruteState.results = [];
        question.bruteState.foundCorrect = false;
        question.bruteState.correctCombinations = [];

        const problem = getProblem(question);
        if (!problem) {
            log.fail('Problem не найден в DOM');
            return;
        }

        clearHighlight(problem);
        showProblem(problem);
        scrollToProblem(problem);
        updatePanel();

        async function submitAndWait() {
            signal?.throwIfAborted();
            if (!submitAnswer(problem) && signal) return 'unknown';
            await delay(900);
            signal?.throwIfAborted();
            return checkResult(problem);
        }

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

                signal?.throwIfAborted();
                selectOption(problem, i);
                const result = await submitAndWait();
                if (signal && result === 'unknown') return;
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

                signal?.throwIfAborted();
                selectCombination(problem, combo);
                const result = await submitAndWait();
                if (signal && result === 'unknown') return;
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

        signal?.throwIfAborted();
        clearHighlight(problem);

        if (question.bruteState.correctCombinations.length > 0) {
            const bestCombo = question.bruteState.correctCombinations[0];
            if (question.questionType === 'radio') {
                selectOption(problem, bestCombo[0]);
            } else {
                selectCombination(problem, bestCombo);
            }
            if (!signal || !CONFIG.stopOnFirstCorrect) await submitAndWait();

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
        const video = await playVideo(questionPlayer(q), 'end');
        if (video) {
            isAtVideoEnd = true;
            updatePanel();
        }
        return video;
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

        const started = await playVideo(questionPlayer(question), question.time + CONFIG.seekOffset);
        problem.classList.add('quiz-navigator-highlight');
        setTimeout(() => problem.classList.remove('quiz-navigator-highlight'), 3000);
        updatePanel();
        return started;
    }

    function advanceUnit(status) {
        const next = document.querySelector('.sequence-nav-button.button-next:not(:disabled):not(.disabled):not([aria-disabled="true"])');
        if (!next) {
            status.textContent = 'Переход к следующей части недоступен.';
            return;
        }
        status.textContent = '';
        next.click();
    }

    function setupLectureRun(panel, status) {
        const button = panel.querySelector('#qn-auto');
        const resume = panel.querySelector('#qn-resume');
        let session;

        function stop() {
            if (!session) return;
            session.abort();
            actionId++;
            status.textContent = 'Автопроход остановлен.';
            button.disabled = true;
        }

        async function waitForAnswer(q, signal) {
            status.textContent = `Вопрос ${currentQuestionIndex + 1}. Ответьте вручную и отправьте ответ. Если результат не распознан, нажмите «Продолжить».`;
            let confirmed = false;
            resume.onclick = () => { confirmed = true; };
            resume.hidden = false;
            try {
                while (!confirmed) {
                    signal.throwIfAborted();
                    const problem = getProblem(q);
                    if (problem && checkResult(problem) === 'correct') break;
                    await delay(200);
                }
            } finally {
                resume.hidden = true;
                resume.onclick = null;
            }
        }

        async function finishLecture(signal) {
            // Последние вопросы могли быть пропущены как уже решённые.
            currentQuestionIndex = questions.length - 1;
            const video = await jumpToVideoEnd();
            signal.throwIfAborted();
            if (!video) return;
            status.textContent = 'Финал · Жду окончания видео…';
            const listeners = new AbortController();
            const options = { signal: listeners.signal };
            const activeUnit = document.querySelector('[aria-controls="seq_content"][aria-selected="true"]');
            let advanced = false;
            let timeout;
            try {
                // Open edX иногда сам нажимает «Далее» при завершении ролика.
                document.addEventListener('click', event => {
                    if (event.target.closest?.('.sequence-nav-button.button-next')) advanced = true;
                }, { ...options, capture: true });
                await new Promise((resolve, reject) => {
                    const failed = () => reject(new Error('Не удалось дождаться окончания видео.'));
                    signal.addEventListener('abort', () => reject(signal.reason), options);
                    video.addEventListener('ended', resolve, options);
                    video.addEventListener('error', failed, options);
                    timeout = setTimeout(failed, 60000);
                    if (video.error) failed();
                    else if (video.ended) resolve();
                });
                // Даём штатному обработчику ended завершить переход.
                await delay(350);
                signal.throwIfAborted();
                if (!panel.isConnected || !video.isConnected) return;
                if (advanced || (activeUnit && !activeUnit.matches('[aria-selected="true"]'))) {
                    status.textContent = '';
                    return;
                }
                advanceUnit(status);
            } finally {
                clearTimeout(timeout);
                listeners.abort();
            }
        }

        button.onclick = async () => {
            if (session) return stop();
            if (questions.some(q => q.bruteState.isRunning)) {
                status.textContent = 'Дождитесь окончания ручного перебора.';
                return;
            }
            session = new AbortController();
            const { signal } = session;
            button.textContent = '■ Стоп';
            panel.classList.add('qn-running');
            try {
                for (const [index, q] of questions.entries()) {
                    signal.throwIfAborted();
                    const problem = getProblem(q);
                    if (!problem) throw new Error(`Вопрос ${index + 1} не найден`);
                    if (checkResult(problem) === 'correct') continue;
                    const started = await goToQuestion(index);
                    signal.throwIfAborted();
                    if (!started) return;
                    getVideoForQuestion(q)?.pause();
                    status.textContent = `Авто · Вопрос ${index + 1} из ${questions.length}`;
                    const fields = problem.querySelectorAll('input[type="radio"], input[type="checkbox"]');
                    const mixed = problem.querySelector('input[type="text"], input[type="number"], textarea, select') ||
                        (q.questionType === 'radio' && new Set([...fields].map(field => field.name)).size > 1);
                    if (!mixed && fields.length === q.options.length && q.options.length &&
                        ['radio', 'checkbox'].includes(q.questionType)) {
                        await bruteForceQuestion(q, signal);
                        signal.throwIfAborted();
                        if (q.bruteState.foundCorrect) continue;
                    }
                    await waitForAnswer(q, signal);
                }
                signal.throwIfAborted();
                await finishLecture(signal);
            } catch (error) {
                if (!signal.aborted) status.textContent = 'Автопроход остановлен. ' + error.message;
            } finally {
                session = null;
                button.disabled = false;
                button.textContent = '▶ Пройти';
                panel.classList.remove('qn-running');
            }
        };
        // Пока идёт обход, исключаем конкурирующую перемотку и повторные отправки.
        panel.addEventListener('click', event => {
            if (!session) return;
            const target = event.target.closest('button');
            if (target?.matches('#quiz-nav-close, #qn-next')) return stop();
            if (target?.matches('#qn-auto, #qn-resume, #quiz-nav-collapse')) return;
            event.stopImmediatePropagation();
        }, true);
        return stop;
    }

    // ---------------------------------------------------------
    // Создание панели
    // ---------------------------------------------------------

    function createPanel() {
        const players = [...document.querySelectorAll(playerSelector)];
        if (!questions.length && !players.length) return;
        // Если разметка вопроса ещё не загрузилась, не выдаём лекцию за практику.
        const quizPending = document.querySelector('.xblock-student_view-invideoquiz') ||
            players.some(player => Object.keys(config[player.id.replace(/^video_/, '')] || {}).length);
        if (!questions.length && quizPending) {
            log.warn('Видеотест найден, но вопросы пока недоступны.');
            return;
        }
        document.getElementById(CONFIG.panelId)?.remove();

        const panel = document.createElement('section');
        panel.id = CONFIG.panelId;
        panel.setAttribute('aria-label', 'Navigator PRO');
        panel.innerHTML = `
            <div class="qn-header">
                <button type="button" id="qn-start" title="Воспроизвести видео" aria-label="Воспроизвести видео">▶</button>
                <button type="button" class="qn-icon" id="quiz-nav-collapse" aria-controls="quiz-nav-content"></button>
                <strong>Navigator <span>PRO</span></strong>
                <button type="button" class="qn-icon" id="quiz-nav-close" title="Закрыть панель" aria-label="Закрыть панель">×</button>
                ${questions.length ? '<div id="quiz-nav-compact-controls"></div><button type="button" id="qn-auto">▶ Пройти</button><button type="button" id="qn-resume" hidden>Продолжить</button>' :
                    '<button type="button" id="qn-pass" title="Запустить видео и перейти к финалу">▶ Пройти</button>'}
                <button type="button" id="qn-next" title="Следующая часть курса">Далее →</button>
            </div>
            <div id="quiz-video-status" role="status"></div>
            <div id="quiz-nav-content"></div>`;
        const content = panel.querySelector('#quiz-nav-content');
        const status = panel.querySelector('#quiz-video-status');
        panel.querySelector('#qn-start').onclick = () => {
            if (questions.length) playVideo(questionPlayer(questions[currentQuestionIndex]));
            else content.querySelector('#qn-play').click();
        };
        const toggle = panel.querySelector('#quiz-nav-collapse');
        function renderState() {
            panel.classList.toggle('qn-compact', collapsed);
            content.hidden = collapsed;
            toggle.textContent = collapsed ? '+' : '−';
            toggle.title = collapsed ? 'Развернуть панель' : 'Свернуть панель';
            toggle.setAttribute('aria-label', toggle.title);
            toggle.setAttribute('aria-expanded', String(!collapsed));
        }
        toggle.onclick = () => {
            collapsed = !collapsed;
            renderState();
        };
        renderState();
        document.body.appendChild(panel);

        const stopRun = questions.length ? setupLectureRun(panel, status) : null;
        if (questions.length) {
            updatePanel();
        } else {
            content.innerHTML = `
                <label for="qn-video">Видео без вопросов</label>
                <select id="qn-video"></select>
                <div class="qn-tools">
                    <button type="button" id="qn-play">▶ Воспроизвести</button>
                    <input type="number" id="qn-time" aria-label="Позиция в секундах" min="0" required value="0">
                    <button type="button" id="qn-seek">Перейти (с)</button>
                    <button type="button" id="qn-end">Финал ▶</button>
                </div>`;
            const select = content.querySelector('select');
            players.forEach((player, index) => {
                const title = player.closest('.xblock')?.querySelector('h3')?.textContent.trim();
                select.add(new Option(title || 'Видео ' + (index + 1), index));
            });
            function run(target) {
                const player = players[select.selectedIndex];
                player.scrollIntoView({ behavior: 'smooth', block: 'center' });
                return playVideo(player, target);
            }
            const seconds = content.querySelector('input');
            content.querySelector('#qn-play').onclick = () => run(null);
            content.querySelector('#qn-seek').onclick = () => {
                if (seconds.reportValidity()) run(seconds.valueAsNumber);
            };
            content.querySelector('#qn-end').onclick = () => run('end');
            const pass = panel.querySelector('#qn-pass');
            pass.onclick = async () => {
                pass.disabled = true;
                try {
                    await run('end');
                } finally {
                    pass.disabled = false;
                }
            };
        }

        // Open edX меняет содержимое урока без перезагрузки документа.
        const anchor = players[0] || questions[0].element;
        const observer = new MutationObserver(() => {
            if (!panel.isConnected) {
                stopRun?.();
                return observer.disconnect();
            }
            if (anchor.isConnected) return;
            stopRun?.();
            observer.disconnect();
            actionId++;
            panel.remove();
            startNavigator(collapsed);
        });
        observer.observe(document.body, { childList: true, subtree: true });
        panel.querySelector('#quiz-nav-close').onclick = () => {
            observer.disconnect();
            panel.remove();
        };
        panel.querySelector('#qn-next').onclick = () => advanceUnit(status);
    }

    function updatePanel() {
        const panel = document.getElementById(CONFIG.panelId);
        if (!panel) return;
        const content = panel.querySelector('#quiz-nav-content');
        const compact = panel.querySelector('#quiz-nav-compact-controls');
        if (!content || !compact) return;

        // Обе панели используют одни и те же действия и состояние кнопок.
        compact.replaceChildren();
        function compactButton(name, source, label) {
            const button = document.createElement('button');
            button.type = 'button';
            button.id = 'quiz-nav-compact-' + name;
            button.textContent = label;
            button.title = source.textContent;
            button.disabled = source.disabled;
            button.onclick = () => source.click();
            compact.appendChild(button);
        }

        content.innerHTML = '';

        const infoBar = document.createElement('div');
        infoBar.style.cssText = `display: flex; gap: 8px; margin-bottom: 10px; padding: 6px 10px; background: #16213e; border-radius: 6px; font-size: 11px; color: #888; align-items: center;`;
        infoBar.innerHTML = `<span>Вопрос ${currentQuestionIndex + 1} из ${questions.length} · Стоп после 1-го успеха: <b style="color:#4ade80;">${CONFIG.stopOnFirstCorrect ? 'ДА' : 'НЕТ'}</b></span>`;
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
        compactButton('prev', prevBtn, isAtFirstQuestion() ? '◀ К первому' : '◀ Пред.');
        compactButton('next', nextBtn, isAtLastQuestion() ? nextBtn.textContent : 'След ▶');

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
            compactButton('brute', bruteBtn, q.bruteState.isRunning ? '⏳ Перебор…' : '🔍 Перебор');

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
        #quiz-audit-panel-pro {
            position:fixed; bottom:16px; left:16px; z-index:999999; width:496px;
            max-width:calc(100vw - 32px); max-height:75vh; overflow:auto;
            background:#151927; color:#f3f5ff; border:1px solid #383f56; border-radius:16px;
            box-shadow:0 12px 36px #06091945; padding:14px; color-scheme:dark;
            font:14px/1.4 "Segoe UI",Arial,sans-serif; text-align:left;
        }
        #quiz-audit-panel-pro, #quiz-audit-panel-pro * { box-sizing:border-box; }
        #quiz-audit-panel-pro.qn-compact { width:max-content; padding:9px; }
        #quiz-nav-compact-controls { display:none; }
        #quiz-audit-panel-pro.qn-compact #quiz-nav-compact-controls { display:flex; flex-wrap:wrap; gap:5px; }
        #quiz-audit-panel-pro #quiz-nav-compact-controls button { padding:0 8px; }
        #quiz-audit-panel-pro #quiz-nav-compact-brute { background:#963848; border-color:#b85060; }
        #quiz-audit-panel-pro #qn-next { margin-left:auto; }
        #quiz-audit-panel-pro .qn-header, #quiz-audit-panel-pro .qn-tools {
            display:flex; align-items:center; gap:8px; flex-wrap:wrap;
        }
        #quiz-audit-panel-pro .qn-header strong { font:700 15px "Segoe UI",sans-serif; color:#fff; margin-right:auto; }
        #quiz-audit-panel-pro .qn-header span { color:#82e7d2; font-size:11px; letter-spacing:1px; }
        #quiz-audit-panel-pro :is(button,input,select) {
            margin:0; height:36px; min-height:0; min-width:0; width:auto; padding:0 12px;
            font:600 13px/1.2 "Segoe UI",Arial,sans-serif; text-transform:none; letter-spacing:normal;
            border:1px solid #404961; border-radius:9px; background:#282f44; color:#f5f7ff;
            box-shadow:none; text-shadow:none; transition:filter .15s;
        }
        #quiz-audit-panel-pro button { cursor:pointer; white-space:nowrap; }
        #quiz-audit-panel-pro button:hover:not(:disabled) { filter:brightness(1.2); }
        #quiz-audit-panel-pro button:disabled { opacity:.55; cursor:default; }
        #quiz-audit-panel-pro :focus-visible { outline:2px solid #95d8ff; outline-offset:2px; }
        #quiz-audit-panel-pro .qn-icon { width:30px; height:30px; padding:0; font-size:19px; background:transparent; color:#cad2ea; border:0; }
        #quiz-audit-panel-pro #qn-start { width:36px; padding:0; color:#82e7d2; }
        #quiz-audit-panel-pro :is(#qn-pass,#qn-auto) { background:#74e3c9; border-color:transparent; color:#092c29; }
        #quiz-audit-panel-pro.qn-running #qn-auto { background:#ff8c91; color:#401018; }
        #quiz-audit-panel-pro #qn-resume[hidden], #quiz-audit-panel-pro.qn-running #quiz-nav-compact-controls { display:none; }
        #quiz-audit-panel-pro.qn-running :is(#qn-start,#quiz-nav-content button) { opacity:.5; cursor:default; }
        #quiz-audit-panel-pro #qn-next { background:#344372; border-color:#5367a1; }
        #quiz-audit-panel-pro #quiz-nav-content { margin-top:12px; padding-top:12px; border-top:1px solid #343b50; }
        #quiz-audit-panel-pro #quiz-nav-content[hidden] { display:none; }
        #quiz-audit-panel-pro label { display:block; font:600 12px "Segoe UI",sans-serif; color:#b5bfd8; margin:0 0 7px; }
        #quiz-audit-panel-pro select, #quiz-audit-panel-pro input { background:#101421; font-weight:400; }
        #quiz-audit-panel-pro select { width:100%; margin-bottom:12px; }
        #quiz-audit-panel-pro input { width:76px; padding:0 8px; }
        #quiz-audit-panel-pro .qn-tools button { flex:auto; }
        #quiz-video-status:not(:empty) { margin-top:8px; color:#ffda90; font-size:13px; }
        @media(max-width:470px) {
            #quiz-audit-panel-pro .qn-header strong { display:none; }
            #quiz-audit-panel-pro #qn-pass { margin-left:auto; }
            #quiz-audit-panel-pro .qn-header { gap:4px; }
        }
        .quiz-navigator-active { outline: 3px solid rgba(255, 217, 61, .6) !important; transition: outline 0.3s ease; }
        .quiz-navigator-highlight { animation: quizNavigatorPulse .7s ease-in-out 4; }
        .quiz-navigator-correct { outline: 3px solid #22c55e !important; box-shadow: 0 0 20px rgba(34, 197, 94, .3); }
        .quiz-navigator-incorrect { outline: 3px solid #ef4444 !important; box-shadow: 0 0 20px rgba(239, 68, 68, .2); }
        @keyframes quizNavigatorPulse { 0% { box-shadow: 0 0 0 rgba(255, 217, 61, 0); } 50% { box-shadow: 0 0 30px rgba(255, 217, 61, .6); } 100% { box-shadow: 0 0 0 rgba(255, 217, 61, 0); } }
        #quiz-nav-content::-webkit-scrollbar { width: 4px; }
        #quiz-nav-content::-webkit-scrollbar-track { background: #1a1a2e; }
        #quiz-nav-content::-webkit-scrollbar-thumb { background: #2d2d44; border-radius: 2px; }
    `;
    style.id = 'quiz-nav-style';
    if (!document.getElementById(style.id)) document.head.appendChild(style);

    createPanel();
})();
