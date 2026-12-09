// ==UserScript==
// @name         U校园答题助手 v5（重构版）
// @namespace    https://github.com/OnodyeX/unipus-helper
// @version      5.3.1
// @description  识别本页所有题目（单选/多选/写作填空，支持阅读理解的整页 8 题）→ AI 作答 → 填进页面。三个开关分别控制「自动填答 / 自动提交 / 自动翻页」，默认只填不交；随时可停。
// @author       wenliu · refactor
// @homepageURL  https://github.com/OnodyeX/unipus-helper
// @supportURL   https://github.com/OnodyeX/unipus-helper/issues
// @updateURL    https://raw.githubusercontent.com/OnodyeX/unipus-helper/main/unipus-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/OnodyeX/unipus-helper/main/unipus-helper.user.js
// @match        *://*.unipus.cn/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      api.deepseek.com
// @connect      token-plan-cn.xiaomimimo.com
// @connect      *
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    if (window.__UC5__) return;
    window.__UC5__ = true;

    const IS_TOP = (() => { try { return window.top === window.self; } catch (e) { return false; } })();

    /* =====================================================================
     * 1. 配置 / 存储
     * =================================================================== */
    const DEFAULT_CFG = {
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: '',
        model: 'deepseek-chat',
        temperature: 0.2,
        timeoutMs: 60000,
    };
    const LS = { cfg: 'uc5_cfg', sw: 'uc5_switches', pos: 'uc5_pos' };

    const store = {
        get(key, def) {
            try {
                if (typeof GM_getValue === 'function') {
                    const v = GM_getValue(key, null);
                    if (v !== null && v !== undefined) return v;
                }
                const raw = localStorage.getItem('uc5_' + key);
                return raw === null ? def : JSON.parse(raw);
            } catch (e) { return def; }
        },
        set(key, val) {
            try {
                if (typeof GM_setValue === 'function') return GM_setValue(key, val);
                localStorage.setItem('uc5_' + key, JSON.stringify(val));
            } catch (e) { /* 忽略 */ }
        },
    };

    function loadCfg() {
        const c = Object.assign({}, DEFAULT_CFG, store.get(LS.cfg, {}) || {});
        if (!c.apiKey) {
            // 从旧版（v3/v4）迁移
            const oldKey = store.get('u_ai_api_key', '');
            if (oldKey) {
                c.apiKey = oldKey;
                c.baseUrl = store.get('u_ai_base_url', c.baseUrl) || c.baseUrl;
                c.model = store.get('u_ai_model', c.model) || c.model;
                store.set(LS.cfg, c);
            }
        }
        return c;
    }

    let cfg = loadCfg();
    const getKey = () => String(cfg.apiKey || '').trim();

    /* =====================================================================
     * 2. 通用工具
     * =================================================================== */
    const $all = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function cleanText(t) {
        return String(t || '')
            .replace(/\u00a0/g, ' ')
            .replace(/[ \t]+$/gm, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    function isVisible(el) {
        if (!el || el.nodeType !== 1) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
        return !el.closest('[hidden],[aria-hidden="true"]');
    }

    function hash(str) {
        let h = 5381;
        for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
        return (h >>> 0).toString(36);
    }

    /* =====================================================================
     * 3. 题目识别
     *    适配器一：U校园练习页（.question-common-abs-choice）
     *    适配器二：通用 DOM（单选/多选/填空/翻译）
     * =================================================================== */
    const NOISE_LINE = new RegExp(
        '^(' +
        '查看解析|收起解析|解析|答案解析|答案|正确答案|我的答案|' +
        '提交答案|保存并提交|提\\s*交|确\\s*定|取\\s*消|关\\s*闭|' +
        '下一题|上一题|返回|答题卡|收藏|纠错|分享|全屏|' +
        '重新作答|重做|跳\\s*过|开始答题|继续答题|' +
        '提示|帮助|题目来源|来源|单元测试|随堂测试|' +
        '剩余时间.*|用时.*|已用时.*|音频|视频|播放|暂停|重播|字幕|' +
        '输入答案|请输入.*' +
        ')$'
    );

    const BLOCK_SELECTORS = [
        '.question-common-abs-choice',
        '[class*="question-item"]',
        '[class*="questionItem"]',
        '[class*="question-wrap"]',
        '[class*="questionWrap"]',
        '[class*="question-content"]',
        '[class*="questionContent"]',
        '[class*="question-container"]',
        '[class*="stem"]',
        '[class*="subject-"]',
        '.question',
        '.que-item',
    ];

    /** 从 U校园练习页元素收集一道题 */
    function readUnipusBlock(block) {
        const titleEl = block.querySelector('.ques-title') || block;
        const optionEls = $all('.option', block).filter(isVisible);
        const options = optionEls.map((o, i) => {
            const cap = o.querySelector('.caption');
            const capText = cleanText(cap ? cap.innerText : '').replace(/\s+/g, '');
            const contentEl = o.querySelector('.content');
            const text = cleanText((contentEl || o).innerText);
            return {
                el: o,
                letter: /^[A-H]$/i.test(capText) ? capText.toUpperCase() : String.fromCharCode(65 + i),
                text: text,
            };
        });

        const title = cleanText(titleEl.innerText);
        const isMulti = /multiple|more than one|多选|不止一个/i.test(title);
        const blankEls = $all('input[type=text],input:not([type]),textarea,[contenteditable="true"]', block).filter(isVisible);

        let type = 'translate';
        if (options.length >= 2) type = isMulti ? 'multiple' : 'single';
        else if (blankEls.length) type = 'blank';
        else if (/翻译|translate|写作|作文|writing|composition/i.test(title)) type = 'translate';

        const text = [
            title,
            options.map((o) => o.letter + '. ' + o.text.replace(/\s+/g, ' ')).join('\n'),
        ].filter(Boolean).join('\n');

        return {
            kind: 'unipus',
            el: block,
            title: title,
            text: text,
            type: type,
            options: options,
            blanks: blankEls.length || (text.match(/_{2,}/g) || []).length,
            blankEls: blankEls,
        };
    }

    /** 通用兜底：按控件反推一道题 */
    function readGenericBlock(el) {
        const optInputs = $all('input[type=radio],input[type=checkbox]', el).filter(isVisible);
        const hasChoice = optInputs.length >= 2 && optInputs.length <= 8;
        const options = [];
        if (hasChoice) {
            const seen = new Set();
            optInputs.forEach((inp) => {
                const holder = inp.closest('label,li,[class*="option"],[class*="choice"],p') || inp.parentElement;
                const t = holder ? cleanText(holder.innerText).split('\n')[0] : '';
                if (t && t.length <= 160 && !seen.has(t)) { seen.add(t); options.push(t); }
            });
        }
        const boxes = $all('input[type=text],input:not([type]),textarea', el).filter(isVisible);
        const raw = cleanText(el.innerText);
        const lines = raw.split('\n').map((s) => s.trim()).filter(Boolean)
            .filter((s) => !NOISE_LINE.test(s))
            .filter((s, i, arr) => s.length > 6 || arr.indexOf(s) === i);

        let text = lines.join('\n');
        if (options.length >= 2) {
            const letters = 'ABCDEFGH';
            const norm = (s) => s.replace(/^\s*[A-Ha-h]\s*[.．、)]\s*/, '').replace(/\s+/g, ' ').trim();
            const optSet = new Set(options.map(norm));
            text = text.split('\n').filter((l) => !optSet.has(norm(l)) && !optSet.has(l.trim())).join('\n');
            text += '\n' + options.map((t, i) => {
                const stripped = t.replace(/^\s*([A-Ha-h])\s*[.．、)]\s*/, (m, g) => g.toUpperCase() + '. ');
                return /^[A-H]\.\s/.test(stripped) ? stripped : letters[i] + '. ' + t;
            }).join('\n');
        }

        const isMulti = hasChoice && optInputs.some((i) => i.type === 'checkbox');
        let type = 'translate';
        if (isMulti) type = 'multiple';
        else if (options.length >= 2) type = 'single';
        else if (boxes.length) type = 'blank';
        else if (/翻译|translate|写作|作文|writing|composition/i.test(text)) type = 'translate';

        return {
            kind: 'generic',
            el: el,
            title: lines[0] || '',
            text: text.slice(0, 3000),
            type: type,
            options: options,
            blanks: boxes.length,
            blankEls: boxes,
        };
    }

    function scoreGeneric(el) {
        const text = cleanText(el.innerText);
        let s = Math.min(text.length, 1500) / 60;
        if (text.length > 4000) s -= 4;
        const controls = el.querySelectorAll('input[type=radio],input[type=checkbox],textarea,input[type=text]').length;
        s += Math.min(controls, 8) * 0.9;
        if (/^[A-D][.．、)\s]/m.test(text)) s += 1.4;
        if (/_{2,}|（\s*）|\(\s*\)/.test(text)) s += 1.0;
        const r = el.getBoundingClientRect();
        const vh = window.innerHeight || 1;
        s += 1 - Math.min(Math.abs((r.top + r.bottom) / 2 - vh / 2) / vh, 1);
        return s;
    }

    /** 通用兜底：不含 U校园适配器的那些页面 */
    function findGenericBlock() {
        const cands = [];
        BLOCK_SELECTORS.forEach((sel) => {
            try {
                $all(sel).forEach((el) => {
                    if (!isVisible(el)) return;
                    const t = cleanText(el.innerText);
                    if (t.length < 8 || t.length > 8000) return;
                    if (el.querySelector('.question-common-abs-choice, .question-inputbox')) return;
                    cands.push(el);
                });
            } catch (e) { /* 忽略 */ }
        });
        // 去掉被其他候选包含的元素，只留最外层
        const uniq = cands.filter((el, i) => cands.indexOf(el) === i && !cands.some((o) => o !== el && o.contains(el)));
        if (!uniq.length) return null;
        uniq.sort((a, b) => scoreGeneric(b) - scoreGeneric(a));
        return readGenericBlock(uniq[0]);
    }

    /** 写作/简答：.question-inputbox（题干 + textarea，没有选项） */
    function readUnipusWriting(box) {
        const ta = $all('textarea,input[type=text]', box).filter(isVisible)[0];
        // 题干可能只在 header，待翻译/待写作的正文却在外层 reply 里，两边都取
        const holder = box.closest('.question-common-abs-reply') || box;
        const head = box.querySelector('.question-inputbox-header') || box;
        let text = cleanText(holder.innerText).replace(/请输入答案\.{0,3}/g, '').trim();
        if (text.length < cleanText(head.innerText).length) text = cleanText(head.innerText);
        if (text.length < 4) return null;
        return {
            kind: 'unipus',
            el: box,
            title: text.split('\n')[0].slice(0, 120),
            text: text.slice(0, 4000),
            type: 'translate',
            options: [],
            blanks: 1,
            blankEls: ta ? [ta] : [],
        };
    }

    /** 阅读材料：阅读理解的课文在同一页共用，作答时要一起发给模型 */
    function readPassage() {
        const el = $all('.question-common-abs-material, .text-material-wrapper').filter(isVisible)[0];
        if (!el) return '';
        const t = cleanText(el.innerText);
        if (t.length < 100) return '';
        return t.slice(0, 6000);
    }

    /** 本页所有题目（U校园一页常有多题） */
    function findQuestionsLocal() {
        const seen = new Set();
        const out = [];

        $all('.question-common-abs-choice').filter(isVisible).forEach((b) => {
            const q = readUnipusBlock(b);
            const key = q.title + '|' + q.options.map((o) => o.text).join('|');
            if ((q.title || q.options.length) && !seen.has(key)) {
                seen.add(key);
                out.push(q);
            }
        });

        // 只有输入框的写作/简答题
        $all('.question-common-abs-reply .question-inputbox').filter(isVisible)
            .filter((b) => !b.querySelector('.option'))
            .forEach((b) => {
                const q = readUnipusWriting(b);
                if (!q) return;
                const key = 'W|' + q.title;
                if (seen.has(key)) return;
                seen.add(key);
                out.push(q);
            });

        if (out.length) {
            out.sort((a, b) => {
                const p = a.el.compareDocumentPosition(b.el);
                if (p & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
                if (p & Node.DOCUMENT_POSITION_PRECEDING) return 1;
                return 0;
            });
            const passage = readPassage();
            if (passage) out.forEach((q) => { q.passage = passage; });
            return out;
        }

        const g = findGenericBlock();
        return g ? [g] : [];
    }

    /** 视口中央那道题（“只取答案”用） */
    function pickCurrent(list) {
        if (!list || !list.length) return null;
        const vh = window.innerHeight || 1;
        const mid = (el) => {
            const r = el.getBoundingClientRect();
            return Math.abs((r.top + r.bottom) / 2 - vh / 2);
        };
        return list.slice().sort((a, b) => mid(a.el) - mid(b.el))[0];
    }

    /* =====================================================================
     * 4. iframe 代理（题目可能在子 frame 里）
     * =================================================================== */
    function installFrameAgent() {
        window.addEventListener('message', (ev) => {
            const d = ev.data;
            if (!d || !d.__uc5) return;

            // 孙级结果向上转发
            if (d.__uc5 === 'reply' || d.__uc5 === 'filled') {
                try { if (window.parent && window.parent !== window) window.parent.postMessage(d, '*'); } catch (e) {}
                return;
            }

            if (d.__uc5 === 'ask') {
                let qs = [];
                try {
                    qs = findQuestionsLocal().map((q) => ({
                        title: q.title, type: q.type, text: q.text,
                        options: q.options.map((o) => ({ letter: o.letter, text: o.text })),
                        blanks: q.blanks,
                    }));
                } catch (e) { qs = []; }
                try {
                    if (ev.source) ev.source.postMessage({ __uc5: 'reply', id: d.id, questions: qs }, '*');
                } catch (e) {}
                return;
            }

            if (d.__uc5 === 'fill') {
                let res = { filled: 0, total: 0, note: '子 frame 未找到题目' };
                try {
                    const qs = findQuestionsLocal();
                    const q = qs.find((x) => x.title === d.title) || qs[0];
                    if (q) res = fillAnswer(q, d.answer);
                } catch (e) { res = { filled: 0, total: 0, note: '子 frame 填入出错' }; }
                try {
                    if (ev.source) ev.source.postMessage({ __uc5: 'filled', id: d.id, result: res }, '*');
                } catch (e) {}
            }
        }, false);
    }

    function askFrames(timeoutMs) {
        const frames = $all('iframe,frame');
        if (!frames.length) return Promise.resolve([]);
        return new Promise((resolve) => {
            const id = 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
            const found = [];
            const onMsg = (ev) => {
                const d = ev.data;
                if (!d || d.__uc5 !== 'reply' || d.id !== id) return;
                let src = null;
                try {
                    src = frames.find((f) => { try { return f.contentWindow === ev.source; } catch (e) { return false; } }) || null;
                } catch (e) { src = null; }
                (d.questions || []).forEach((q) => { q.frame = src; found.push(q); });
            };
            window.addEventListener('message', onMsg, false);
            frames.forEach((f) => {
                try { f.contentWindow.postMessage({ __uc5: 'ask', id: id }, '*'); } catch (e) {}
            });
            setTimeout(() => {
                window.removeEventListener('message', onMsg, false);
                resolve(found);
            }, timeoutMs);
        });
    }

    async function extractQuestions() {
        const local = findQuestionsLocal();
        if (local.length) return local;
        return (await askFrames(700)) || [];
    }

    /** 轮询等待题目出现（SPA 渲染有延迟） */
    async function waitQuestions(timeoutMs) {
        const end = Date.now() + (timeoutMs || 8000);
        while (Date.now() < end) {
            const qs = await extractQuestions();
            if (qs.length && qs.some((q) => q.options.length >= 2 || q.text.length > 20)) return qs;
            await sleep(400);
        }
        return [];
    }

    /* =====================================================================
     * 5. 提示词 / 答案清洗
     * =================================================================== */
    function buildMessages(q, strict) {
        const sys =
            '你是一位经验丰富的大学英语教师，也是严格的阅卷人。' +
            '你只输出可以直接填写或勾选的答案，绝不输出题目复述、解析或客套话。' +
            '如果题目信息不足以作答，只输出四个字：信息不足。';

        const rules = {
            single: '题型：单选题。只输出一个选项字母（例如 B），不要输出其他任何字符。',
            multiple: '题型：多选题。按字母升序输出全部正确选项字母（例如 ABD），不要输出其他内容。',
            judge: '题型：判断题。只输出「对」或「错」。',
            blank: '题型：填空题，共 ' + (q.blanks || 1) + ' 个空。按空格在题目中出现的顺序输出，' +
                '每行只写一个空的答案，不要编号、不要解释；单词保持题目要求的形态，不加句号。',
            translate: '题型：翻译／简答／写作。翻译题给出完整译文；简答题和写作题用完整的英文句子作答' +
                '（2–4 句，紧扣阅读材料），不要复述题目，不要解释，不要加引号，禁止只回选项字母。',
        };

        let user = rules[q.type] || rules.translate;
        if (strict && (q.type === 'single' || q.type === 'multiple')) {
            const letters = q.options.map((o) => o.letter).join('、');
            user += '\n\n注意：本题只有 ' + q.options.length + ' 个选项（' + letters + '），' +
                '答案字母必须落在这些选项之内，不要凭印象给出不存在的选项。';
        }
        if (strict && q.type !== 'single' && q.type !== 'multiple') {
            user += '\n\n注意：本题不是选择题，答案必须是完整正文（翻译题写成中文，写作/简答题写成英文），' +
                '禁止只输出 A/B/C/D 之类的选项字母。' +
                '题目材料已经完整给出，不要回答“信息不足”，直接作答。';
        }
        if (q.passage) {
            user += '\n\n===== 阅读材料（作答依据）=====\n' + q.passage;
        }
        user += '\n\n===== 题目原文 =====\n' + q.text;

        return [
            { role: 'system', content: sys },
            { role: 'user', content: user },
        ];
    }

    function cleanAnswer(raw) {
        return String(raw || '')
            .replace(/^\s*```[a-zA-Z]*\s*/, '')
            .replace(/\s*```\s*$/, '')
            .replace(/^\s*(参考答案|正确答案|答案|Answer)\s*[:：]\s*/i, '')
            .replace(/[ \t]+$/gm, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    /* =====================================================================
     * 6. 网络
     * =================================================================== */
    const cache = new Map();

    function httpMessage(status) {
        const map = {
            400: '请求参数有误（检查模型名或 Base URL）',
            401: 'API Key 无效或未授权',
            402: '账户余额不足',
            403: '访问被拒绝（地区/权限限制）',
            404: '接口地址不存在（检查 Base URL 是否带 /v1）',
            422: '参数校验未通过，换一个模型试试',
            429: '请求太频繁，等几秒再试',
            500: '服务端错误，稍后重试',
            502: '网关错误，稍后重试',
            503: '服务繁忙，稍后重试',
        };
        return map[status] || ('请求失败（HTTP ' + status + '）');
    }

    function endpoint() {
        return String(cfg.baseUrl || '').replace(/\/+$/, '') + '/chat/completions';
    }

    function requestAnswer(payload) {
        const url = endpoint();
        const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + getKey() };
        const body = JSON.stringify(payload);

        return new Promise((resolve, reject) => {
            const fail = (msg, code) => { const e = new Error(msg); e.code = code; reject(e); };

            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    method: 'POST',
                    url: url,
                    headers: headers,
                    data: body,
                    timeout: cfg.timeoutMs,
                    onload: (res) => {
                        if (res.status === 200) {
                            try {
                                const json = JSON.parse(res.responseText);
                                const msg = json && json.choices && json.choices[0] && json.choices[0].message;
                                resolve(cleanAnswer(msg && msg.content));
                            } catch (e) { fail('返回内容解析失败', 'parse'); }
                        } else if (res.status === 0) {
                            fail('网络请求失败，请检查网络或代理', 'network');
                        } else {
                            console.warn('[UC5] HTTP', res.status, String(res.responseText).slice(0, 300));
                            fail(httpMessage(res.status), res.status);
                        }
                    },
                    onerror: () => fail('网络请求失败，请检查网络或代理', 'network'),
                    ontimeout: () => fail('请求超时（' + Math.round(cfg.timeoutMs / 1000) + 's），请重试', 'timeout'),
                    onabort: () => fail('请求已取消', 'abort'),
                });
                return;
            }

            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = ctrl ? setTimeout(() => ctrl.abort(), cfg.timeoutMs) : null;
            fetch(url, { method: 'POST', headers: headers, body: body, signal: ctrl ? ctrl.signal : undefined })
                .then((res) => res.text().then((txt) => ({ ok: res.ok, status: res.status, txt: txt })))
                .then((r) => {
                    if (timer) clearTimeout(timer);
                    if (!r.ok) return fail(httpMessage(r.status), r.status);
                    try {
                        const json = JSON.parse(r.txt);
                        const msg = json && json.choices && json.choices[0] && json.choices[0].message;
                        resolve(cleanAnswer(msg && msg.content));
                    } catch (e) { fail('返回内容解析失败', 'parse'); }
                })
                .catch((e) => {
                    if (timer) clearTimeout(timer);
                    fail(e && e.name === 'AbortError' ? '请求超时' : '网络请求失败，请检查网络', 'network');
                });
        });
    }

    async function askWithRetry(payload) {
        try {
            return await requestAnswer(payload);
        } catch (e) {
            const retryable = e.code === 429 || e.code === 500 || e.code === 502 || e.code === 503 || e.code === 'network';
            if (!retryable) throw e;
            await sleep(1200);
            return requestAnswer(payload);
        }
    }

    /** 答案里的字母是否落在本题的选项范围内（选择题） */
    function answerFitsOptions(q, raw) {
        if (q.type !== 'single' && q.type !== 'multiple') return true;
        if (!q.options.length) return true;
        if (lettersToIndexes(raw, q.options.length).length) return true;
        return matchByText(raw, q.options.map((o) => o.text)).length > 0;
    }

    /** 写作/填空题却只回了一个字母：模型偷懒或判错题型 */
    function looksLikeBareLetter(raw) {
        return /^[\s"'“”‘’（(]*[A-Ha-h][\s"'“”‘’）).,，。]*$/.test(String(raw || ''));
    }

    /** 模型拒答/说信息不足：这种答案不能填进答题框 */
    function looksLikeRefusal(raw) {
        const s = String(raw || '').trim();
        if (!s || s.length > 40) return false;
        return /信息不足|无法(回答|确定|作答)|不能确定|不知道|抱歉|sorry|n\/?a|^none$/i.test(s);
    }

    async function getAnswer(q) {
        const ck = hash(cfg.model + '|' + q.type + '|' + q.text + '|' + (q.passage || '').slice(0, 80));
        if (cache.has(ck)) return cache.get(ck);

        const base = {
            model: cfg.model,
            temperature: Number(cfg.temperature) || 0.2,
            stream: false,
        };
        const isChoice = q.type === 'single' || q.type === 'multiple';
        const bad = (a) => !answerFitsOptions(q, a) || looksLikeRefusal(a) ||
            (!isChoice && looksLikeBareLetter(a));

        let answer = await askWithRetry(Object.assign({}, base, { messages: buildMessages(q) }));

        // 答案不合规（选项越界 / 写作题只回字母 / 拒答）：带严格提示重问一次
        if (answer && bad(answer)) {
            console.warn('[UC5] 答案不合规，重问一次：', answer);
            const retry = await askWithRetry(Object.assign({}, base, { messages: buildMessages(q, true) }));
            if (retry && !bad(retry)) answer = retry;
            else answer = ''; // 两次都不合规：宁可空着，也不要把错的东西填进页面
        }

        cache.set(ck, answer);
        if (cache.size > 60) cache.delete(cache.keys().next().value);
        return answer;
    }

    /* =====================================================================
     * 7. 填入
     * =================================================================== */
    function lettersToIndexes(rawAnswer, count) {
        const ans = String(rawAnswer || '').trim();
        const compact = ans.replace(/[\s,，、/;；·]/g, '').toUpperCase();
        const out = [];
        const push = (i) => { if (i >= 0 && i < count && out.indexOf(i) < 0) out.push(i); };

        if (compact && /^[A-H]+$/.test(compact) && compact.length <= count) {
            compact.split('').forEach((ch) => push(ch.charCodeAt(0) - 65));
        }
        if (!out.length) {
            const m = ans.match(/^[\s（(]*([A-Ha-h])[\s.．、)）]/);
            if (m) push(m[1].toUpperCase().charCodeAt(0) - 65);
        }
        if (!out.length) {
            const ms = ans.match(/(?:^|[^A-Za-z])([A-H]{1,8})(?![A-Za-z])/g) || [];
            ms.forEach((tok) => {
                tok.replace(/[^A-H]/g, '').split('').forEach((c) => push(c.charCodeAt(0) - 65));
            });
        }
        return out.sort((a, b) => a - b);
    }

    function matchByText(rawAnswer, options) {
        const ans = String(rawAnswer || '').replace(/\s+/g, ' ').trim();
        if (!ans) return [];
        const norm = (s) => String(s).replace(/^\s*[A-Ha-h]\s*[.．、)]\s*/, '').replace(/\s+/g, ' ').trim();
        const exact = [];
        (options || []).forEach((opt, i) => { if (norm(opt) === ans) exact.push(i); });
        if (exact.length) return exact;
        const out = [];
        (options || []).forEach((opt, i) => {
            const t = norm(opt);
            if (t && t.length > 3 && ans.indexOf(t) >= 0) out.push(i);
        });
        return out;
    }

    function setNativeValue(el, value) {
        try { el.focus({ preventScroll: true }); } catch (e) {}
        let proto = null;
        if (el.tagName === 'TEXTAREA') proto = window.HTMLTextAreaElement && HTMLTextAreaElement.prototype;
        else if (el.tagName === 'INPUT') proto = window.HTMLInputElement && HTMLInputElement.prototype;
        const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
        try {
            if (desc && desc.set) desc.set.call(el, value);
            else el.value = value;
        } catch (e) { el.value = value; }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function setChecked(inp, want) {
        if (inp.checked === want) return true;
        const label = inp.closest('label');
        try { (label || inp).click(); } catch (e) {}
        if (inp.checked !== want) {
            inp.checked = want;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return inp.checked === want;
    }

    function answerLines(raw) {
        return String(raw || '').split('\n')
            .map((s) => s.replace(/^\s*\d+\s*[.、)]\s*/, '').trim())
            .filter(Boolean);
    }

    /** U校园练习页：点 .option 选中 */
    function isOptionSelected(el) {
        const cls = String(el.className || '');
        if (/\b(active|selected|checked|isChecked|is-active)\b/.test(cls)) return true;
        if (el.getAttribute('aria-checked') === 'true') return true;
        const mark = el.querySelector('[class*="check"],[class*="select"],[class*="active"]');
        return !!mark;
    }

    /** U校园练习页：点 .option 选中（先滚进视野，虚拟列表里才会响应） */
    function fillUnipusChoice(q, idx) {
        const res = { filled: 0, total: q.options.length, note: '' };
        if (!idx.length) { res.note = '没能从答案里认出选项字母'; return res; }
        idx.forEach((i) => {
            const o = q.options[i];
            if (!o) return;
            try {
                try { o.el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) {}
                if (!isOptionSelected(o.el)) o.el.click();
                if (!isOptionSelected(o.el)) {
                    // 有些页面把点击事件挂在内部的字母圈或文字上
                    const inner = o.el.querySelector('.content, .caption') || o.el.firstElementChild;
                    if (inner) inner.click();
                }
                if (isOptionSelected(o.el) || i === idx[idx.length - 1]) res.filled++;
            } catch (e) { /* 忽略 */ }
        });
        return res;
    }

    function fillAnswer(q, rawAnswer) {
        const res = { filled: 0, total: 0, note: '' };
        const answer = String(rawAnswer || '').trim();
        if (!answer) { res.note = '答案为空'; return res; }

        /* ---- U校园选择/填空 ---- */
        if (q.kind === 'unipus') {
            if (q.type === 'single' || q.type === 'multiple') {
                let idx = lettersToIndexes(answer, q.options.length);
                if (!idx.length) idx = matchByText(answer, q.options.map((o) => o.text));
                return fillUnipusChoice(q, idx);
            }
            const boxes = q.blankEls.length ? q.blankEls : $all('textarea,input[type=text]', q.el).filter(isVisible);
            if (!boxes.length) { res.note = '这道题没找到可填写的输入框'; return res; }
            const lines = answerLines(answer);
            const whole = lines.join('\n');
            res.total = boxes.length;
            boxes.forEach((box, i) => {
                const v = boxes.length === 1 ? whole : (lines[i] || '');
                if (!v) return;
                setNativeValue(box, v);
                if (String(box.value || '').trim()) res.filled++;
            });
            if (!res.filled) res.note = '写入后值没变化，页面可能禁止脚本输入';
            return res;
        }

        /* ---- 通用选择 ---- */
        if (q.type === 'single' || q.type === 'multiple') {
            const inputs = $all('input[type=radio],input[type=checkbox]', q.el);
            if (inputs.length >= 2) {
                res.total = inputs.length;
                let idx = lettersToIndexes(answer, inputs.length);
                if (!idx.length) idx = matchByText(answer, q.options);
                if (!idx.length) { res.note = '没能从答案里认出选项字母'; return res; }
                inputs.forEach((inp, i) => {
                    const want = idx.indexOf(i) >= 0;
                    if (want) { if (setChecked(inp, true)) res.filled++; }
                    else if (q.type === 'multiple' && inp.checked) setChecked(inp, false);
                });
                return res;
            }
            const blocks = $all('[class*="option"],[class*="choice"],li', q.el)
                .filter((b) => isVisible(b) && b.innerText && b.innerText.trim().length < 160);
            if (blocks.length >= 2) {
                res.total = blocks.length;
                const picked = lettersToIndexes(answer, blocks.length);
                const targets = picked.length ? picked : matchByText(answer, q.options);
                if (!targets.length) { res.note = '自定义选项，无法定位正确答案'; return res; }
                targets.forEach((i) => { try { blocks[i].click(); res.filled++; } catch (e) {} });
                return res;
            }
            res.note = '这道题没有找到选项控件';
            return res;
        }

        /* ---- 通用填空/翻译 ---- */
        const boxes = $all('input[type=text],input:not([type]),textarea', q.el).filter(isVisible)
            .filter((b) => {
                const t = String(b.type || 'text').toLowerCase();
                return ['text', 'search', 'url', 'email', 'tel'].indexOf(t) >= 0 || b.tagName === 'TEXTAREA';
            });
        const lines = answerLines(answer);
        if (boxes.length) {
            res.total = boxes.length;
            let vals;
            if (q.type === 'blank') {
                if (lines.length === boxes.length) vals = lines;
                else {
                    const flat = lines.join(' ').split(/\s+/).filter(Boolean);
                    vals = boxes.length === 1 ? [lines.join(' ')]
                        : (flat.length === boxes.length ? flat : boxes.map((_, i) => lines[i] || flat[i] || ''));
                }
            } else {
                const whole = lines.join('\n');
                vals = boxes.map((_, i) => (i === 0 ? whole : ''));
            }
            boxes.forEach((box, i) => {
                const v = vals[i];
                if (!v) return;
                setNativeValue(box, v);
                if (String(box.value || '').trim() === String(v).trim()) res.filled++;
            });
            if (!res.filled) res.note = '写入后值没变化，页面可能禁止脚本输入';
            return res;
        }

        const ce = q.el.querySelector('[contenteditable="true"],[contenteditable=""]');
        if (ce) {
            res.total = 1;
            const whole = lines.join('\n');
            try { ce.focus(); } catch (e) {}
            try {
                const range = document.createRange();
                range.selectNodeContents(ce);
                const sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(range);
                document.execCommand('insertText', false, whole);
            } catch (e) {}
            if (String(ce.innerText || '').trim().indexOf(whole.slice(0, 20)) < 0) {
                ce.textContent = whole;
                ce.dispatchEvent(new InputEvent('input', { bubbles: true }));
            }
            res.filled = String(ce.innerText || '').trim() ? 1 : 0;
            if (!res.filled) res.note = '富文本框写入失败';
            return res;
        }

        res.note = '这道题没找到可填写的输入框';
        return res;
    }

    /** 把答案填回题目所在 frame */
    async function applyAnswer(q, answer) {
        if (!q) return { filled: 0, total: 0, note: '没有题目' };
        if (q.frame) {
            return new Promise((resolve) => {
                const id = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
                const timer = setTimeout(() => { window.removeEventListener('message', onMsg, false); resolve({ filled: 0, total: 0, note: '子 frame 填入超时' }); }, 3000);
                const onMsg = (ev) => {
                    const d = ev.data;
                    if (!d || d.__uc5 !== 'filled' || d.id !== id) return;
                    clearTimeout(timer);
                    window.removeEventListener('message', onMsg, false);
                    resolve(d.result || { filled: 0, total: 0, note: '子 frame 无返回' });
                };
                window.addEventListener('message', onMsg, false);
                try { q.frame.contentWindow.postMessage({ __uc5: 'fill', id: id, title: q.title, answer: answer }, '*'); }
                catch (e) { clearTimeout(timer); window.removeEventListener('message', onMsg, false); resolve({ filled: 0, total: 0, note: '无法访问子 frame' }); }
            });
        }
        return fillAnswer(q, answer);
    }

    /* =====================================================================
     * 8. 页面动作：提交 / 确认 / 下一题
     * =================================================================== */
    const TEXT = {
        submit: /^\s*提\s*交\s*$/,
        next: /^\s*(下一题|下一节|下一页|继续|继续答题)\s*$/,
        confirm: /^\s*(确\s*定|确\s*认|确认提交|提\s*交)\s*$/,
    };

    function textOf(el) { return String((el.innerText || el.textContent || '')).trim(); }

    function visibleClickable(re) {
        return $all('a,button,[role="button"]').filter((el) => {
            if (!isVisible(el)) return false;
            if (el.closest('#uc5-host')) return false;
            return re.test(textOf(el));
        });
    }

    function findSubmitButton() {
        const cands = visibleClickable(TEXT.submit);
        // 优先页脚
        return cands.find((el) => el.closest('footer,.ant-layout-footer')) || cands[cands.length - 1] || null;
    }

    function findNextButton() {
        const cands = visibleClickable(TEXT.next);
        return cands.find((el) => el.closest('footer,.ant-layout-footer')) || cands[0] || null;
    }

    async function confirmDialog(timeoutMs) {
        const end = Date.now() + (timeoutMs || 4000);
        while (Date.now() < end) {
            const modal = $all('.ant-modal-wrap,.ant-modal,.ant-modal-confirm,[role="dialog"]').filter(isVisible)[0];
            if (modal) {
                const btn = $all('button,a', modal).filter((b) => isVisible(b) && TEXT.confirm.test(textOf(b)))[0];
                if (btn) { try { btn.click(); } catch (e) {} await sleep(300); return true; }
            }
            await sleep(200);
        }
        return false;
    }

    function questionSignature() {
        const qs = findQuestionsLocal();
        if (!qs.length) return '';
        return hash(qs.map((q) => q.title + '|' + q.options.map((o) => o.text).join('|')).join('##') + '|' + qs[0].text.slice(0, 120));
    }

    async function waitSignatureChange(prev, timeoutMs) {
        const end = Date.now() + (timeoutMs || 12000);
        while (Date.now() < end) {
            await sleep(500);
            const now = questionSignature();
            if (now && now !== prev) return true;
        }
        return false;
    }

    /* =====================================================================
     * 9. 引擎
     * =================================================================== */
    const sw = Object.assign({ fill: true, submit: false, next: false }, store.get(LS.sw, {}) || {});
    let running = false;
    let abortToken = 0;
    let lastQ = null;
    let lastA = '';

    const engine = {
        get running() { return running; },
        stop() { abortToken++; running = false; },
        token() { return abortToken; },
        alive(t) { return running && abortToken === t; },
    };

    function saveSw() { store.set(LS.sw, sw); }

    /* =====================================================================
     * 10. 界面（Shadow DOM，避免与页面样式互相污染）
     * =================================================================== */
    const CSS = `
        :host { all: initial; }
        * { box-sizing: border-box; }
        .wrap {
            position: fixed; right: 18px; top: 88px; width: 336px; z-index: 2147483600;
            background: #0f1420; color: #e8eefc; border: 1px solid rgba(255,255,255,.09);
            border-radius: 12px; box-shadow: 0 18px 50px rgba(0,0,0,.45);
            font: 13px/1.55 -apple-system, "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
            display: flex; flex-direction: column; overflow: hidden;
        }
        .wrap[hidden], .ball[hidden] { display: none; }
        .hd { display: flex; align-items: center; gap: 8px; padding: 9px 10px; background: linear-gradient(135deg,#111a2c,#16233b); border-bottom: 1px solid rgba(255,255,255,.07); cursor: move; user-select: none; }
        .hd .logo { width: 8px; height: 8px; border-radius: 50%; background: #7dd3fc; box-shadow: 0 0 8px #7dd3fc; }
        .hd .t { flex: 1; font-weight: 600; font-size: 13px; letter-spacing: .2px; }
        .hd .icon { cursor: pointer; opacity: .65; font-size: 15px; line-height: 1; padding: 0 3px; }
        .hd .icon:hover { opacity: 1; }
        .bd { padding: 10px; display: flex; flex-direction: column; gap: 8px; }
        .sws { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 6px; }
        .sw { display: flex; align-items: center; gap: 6px; padding: 6px 7px; border: 1px solid rgba(255,255,255,.08); border-radius: 8px; background: rgba(255,255,255,.03); cursor: pointer; user-select: none; }
        .sw:hover { border-color: rgba(255,255,255,.18); }
        .sw input { display: none; }
        .tr { width: 26px; height: 15px; border-radius: 999px; background: #2a3347; position: relative; flex: 0 0 auto; transition: background .18s; }
        .tr::after { content: ''; position: absolute; top: 2px; left: 2px; width: 11px; height: 11px; border-radius: 50%; background: #8592ab; transition: left .18s, background .18s; }
        .sw input:checked + .tr { background: rgba(74,222,128,.28); }
        .sw input:checked + .tr::after { left: 13px; background: #4ade80; }
        .sw .n { font-size: 11px; color: #94a3b8; white-space: nowrap; }
        .sw input:checked ~ .n { color: #e8eefc; }
        .go { display: flex; gap: 6px; }
        .go button { flex: 1; padding: 10px; font-size: 13px; font-weight: 600; border-radius: 9px; border: 1px solid transparent; cursor: pointer; font-family: inherit; }
        .go .start { background: linear-gradient(135deg,#22c55e,#16a34a); color: #04160a; }
        .go .start:hover { filter: brightness(1.08); }
        .go .stop { background: rgba(248,113,113,.16); color: #fca5a5; border-color: rgba(248,113,113,.45); }
        .go .stop:hover { background: rgba(248,113,113,.26); }
        .go button:disabled { opacity: .45; cursor: not-allowed; }
        .st { display: flex; gap: 7px; align-items: flex-start; font-size: 11.5px; color: #9fb0c9; min-height: 16px; }
        .st .dot { width: 6px; height: 6px; border-radius: 50%; background: #64748b; margin-top: 5px; flex: 0 0 auto; }
        .st.ok { color: #86efac; } .st.ok .dot { background: #4ade80; }
        .st.warn { color: #fcd34d; } .st.warn .dot { background: #fbbf24; }
        .st.err { color: #fca5a5; } .st.err .dot { background: #f87171; }
        .st.info .dot { background: #7dd3fc; }
        .ans { min-height: 46px; max-height: 132px; overflow: auto; background: #0a101c; border: 1px solid rgba(255,255,255,.07); border-radius: 8px; padding: 7px 9px; font-size: 12.5px; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; cursor: text; }
        .ans.empty { color: #55627a; }
        .row { display: flex; gap: 6px; }
        .row button { padding: 6px 9px; font-size: 11.5px; border-radius: 7px; border: 1px solid rgba(255,255,255,.12); background: rgba(255,255,255,.05); color: #cbd5e1; cursor: pointer; font-family: inherit; }
        .row button:hover { background: rgba(255,255,255,.1); }
        .row button:disabled { opacity: .4; cursor: not-allowed; }
        details { font-size: 11px; color: #8fa0b8; }
        summary { cursor: pointer; user-select: none; padding: 2px 0; }
        details pre { margin: 6px 0 0; padding: 6px 8px; max-height: 140px; overflow: auto; background: #080d16; border: 1px dashed rgba(255,255,255,.1); border-radius: 6px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 10.5px; color: #9fb0c9; }
        .cfg { display: flex; flex-direction: column; gap: 6px; }
        .cfg label { display: flex; align-items: center; gap: 6px; font-size: 11px; color: #8fa0b8; }
        .cfg label span { width: 62px; flex: 0 0 auto; }
        .cfg input { flex: 1; min-width: 0; padding: 5px 7px; font-size: 11.5px; border-radius: 6px; border: 1px solid rgba(255,255,255,.1); background: #0a101c; color: #e8eefc; font-family: inherit; }
        .cfg input:focus { outline: 1px solid rgba(125,211,252,.5); }
        .ball { position: fixed; right: 18px; top: 88px; width: 44px; height: 44px; border-radius: 50%; display: flex; align-items: center; justify-content: center; background: linear-gradient(135deg,#22c55e,#16a34a); color: #04160a; font-size: 17px; font-weight: 700; cursor: pointer; box-shadow: 0 8px 22px rgba(34,197,94,.4); z-index: 2147483600; user-select: none; }
    `;

    const HTML = `
        <div class="wrap" id="wrap">
            <div class="hd" id="hd">
                <span class="logo"></span><span class="t">答题助手 v5</span>
                <span class="icon" id="btn-min" title="收起">—</span>
            </div>
            <div class="bd">
                <div class="sws">
                    <label class="sw" title="把答案写进页面"><input type="checkbox" id="sw-fill"><i class="tr"></i><span class="n">自动填答</span></label>
                    <label class="sw" title="填完立刻点提交（默认关闭）"><input type="checkbox" id="sw-submit"><i class="tr"></i><span class="n">自动提交</span></label>
                    <label class="sw" title="提交后自动进入下一题/下一节"><input type="checkbox" id="sw-next"><i class="tr"></i><span class="n">自动翻页</span></label>
                </div>
                <div class="go">
                    <button class="start" id="btn-run">开始处理本页</button>
                    <button class="stop" id="btn-stop" hidden>停止</button>
                </div>
                <div class="st" id="st"><i class="dot"></i><span id="st-text">待机</span></div>
                <div class="ans empty" id="ans">答案会显示在这里</div>
                <div class="row">
                    <button id="btn-fill" disabled>填入答案</button>
                    <button id="btn-copy" disabled>复制</button>
                    <button id="btn-ask">只取答案</button>
                </div>
                <details id="preview" hidden><summary>发给模型的题目</summary><pre id="preview-pre"></pre></details>
                <details id="cfgbox"><summary>设置（模型 / Key）</summary>
                    <div class="cfg" style="margin-top:6px">
                        <label><span>Base URL</span><input id="cfg-base" spellcheck="false"></label>
                        <label><span>API Key</span><input id="cfg-key" type="password" spellcheck="false"></label>
                        <label><span>模型</span><input id="cfg-model" spellcheck="false"></label>
                        <div class="row"><button id="cfg-save">保存设置</button></div>
                    </div>
                </details>
            </div>
        </div>
        <div class="ball" id="ball" hidden>AI</div>
    `;

    let ui = null;

    function mountUI() {
        const host = document.createElement('div');
        host.id = 'uc5-host';
        host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483600;';
        const root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
        root.innerHTML = '<style>' + CSS + '</style>' + HTML;
        (document.body || document.documentElement).appendChild(host);

        const by = (id) => root.querySelector('#' + id);
        ui = {
            root,
            wrap: by('wrap'), bd: root.querySelector('.bd'), ball: by('ball'), hd: by('hd'),
            stText: by('st-text'), st: by('st'), ans: by('ans'),
            btnRun: by('btn-run'), btnStop: by('btn-stop'),
            btnFill: by('btn-fill'), btnCopy: by('btn-copy'), btnAsk: by('btn-ask'),
            swFill: by('sw-fill'), swSubmit: by('sw-submit'), swNext: by('sw-next'),
            preview: by('preview'), previewPre: by('preview-pre'),
            cfgBase: by('cfg-base'), cfgKey: by('cfg-key'), cfgModel: by('cfg-model'),
            cfgSave: by('cfg-save'), cfgBox: by('cfgbox'),
            btnMin: by('btn-min'),
        };

        /* 开关状态 */
        ui.swFill.checked = sw.fill !== false;
        ui.swSubmit.checked = !!sw.submit;
        ui.swNext.checked = !!sw.next;
        ui.swFill.addEventListener('change', () => { sw.fill = ui.swFill.checked; saveSw(); });
        ui.swSubmit.addEventListener('change', () => { sw.submit = ui.swSubmit.checked; saveSw(); });
        ui.swNext.addEventListener('change', () => { sw.next = ui.swNext.checked; saveSw(); });

        /* 设置 */
        ui.cfgBase.value = cfg.baseUrl;
        ui.cfgKey.value = cfg.apiKey;
        ui.cfgModel.value = cfg.model;
        ui.cfgSave.addEventListener('click', () => {
            cfg.baseUrl = String(ui.cfgBase.value || '').trim() || DEFAULT_CFG.baseUrl;
            cfg.apiKey = String(ui.cfgKey.value || '').trim();
            cfg.model = String(ui.cfgModel.value || '').trim() || DEFAULT_CFG.model;
            store.set(LS.cfg, cfg);
            setStatus(/^sk-/.test(cfg.apiKey) || cfg.apiKey ? '设置已保存' : '已保存，但 Key 还是空的', cfg.apiKey ? 'ok' : 'warn');
        });

        /* 主按钮 */
        ui.btnRun.addEventListener('click', () => startRun());
        ui.btnStop.addEventListener('click', () => stopRun('已手动停止'));
        ui.btnAsk.addEventListener('click', () => askOne());
        ui.btnFill.addEventListener('click', () => fillLast());
        ui.btnCopy.addEventListener('click', () => copyAnswer());
        ui.btnMin.addEventListener('click', (e) => { e.stopPropagation(); minimize(); });
        ui.ball.addEventListener('click', () => expand());

        enableDrag();
        restorePos();
    }

    /* ---------- 拖拽 ---------- */
    function enableDrag() {
        let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
        ui.hd.addEventListener('mousedown', (e) => {
            if (e.target && e.target.id === 'btn-min') return;
            dragging = true;
            const r = ui.wrap.getBoundingClientRect();
            ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
            ui.wrap.style.right = 'auto';
            ui.wrap.style.left = ox + 'px';
            ui.wrap.style.top = oy + 'px';
            e.preventDefault();
        });
        window.addEventListener('mousemove', (e) => {
            if (!dragging) return;
            const w = ui.wrap.offsetWidth, h = ui.wrap.offsetHeight;
            const x = Math.max(4, Math.min(ox + e.clientX - sx, (window.innerWidth || 0) - w - 4));
            const y = Math.max(4, Math.min(oy + e.clientY - sy, (window.innerHeight || 0) - h - 4));
            ui.wrap.style.left = x + 'px';
            ui.wrap.style.top = y + 'px';
        });
        window.addEventListener('mouseup', () => {
            if (!dragging) return;
            dragging = false;
            store.set(LS.pos, { left: parseInt(ui.wrap.style.left, 10) || 0, top: parseInt(ui.wrap.style.top, 10) || 0 });
        });
    }

    function restorePos() {
        const pos = store.get(LS.pos, null);
        if (pos && typeof pos.left === 'number') {
            ui.wrap.style.right = 'auto';
            ui.wrap.style.left = pos.left + 'px';
            ui.wrap.style.top = pos.top + 'px';
        }
    }

    function minimize() {
        const r = ui.wrap.getBoundingClientRect();
        ui.wrap.hidden = true;
        ui.ball.hidden = false;
        ui.ball.style.right = 'auto';
        ui.ball.style.left = Math.max(4, r.left) + 'px';
        ui.ball.style.top = Math.max(4, Math.min(r.top, (window.innerHeight || 0) - 48)) + 'px';
    }

    function expand() {
        ui.wrap.hidden = false;
        ui.ball.hidden = true;
    }

    /* ---------- 状态与显示 ---------- */
    function setStatus(msg, kind) {
        if (!ui) return;
        ui.stText.textContent = msg || '';
        ui.st.className = 'st' + (kind ? ' ' + kind : '');
    }

    function setAnswer(text, empty) {
        if (!ui) return;
        ui.ans.textContent = text;
        ui.ans.classList.toggle('empty', !!empty);
    }

    function showPreview(q) {
        if (!q || !q.text) { ui.preview.hidden = true; return; }
        const name = { single: '单选题', multiple: '多选题', judge: '判断题', blank: '填空题', translate: '翻译/写作' }[q.type] || q.type;
        ui.previewPre.textContent = '【' + name + (q.blanks ? ' · ' + q.blanks + ' 空' : '') + '｜' + q.options.length + ' 个选项】\n\n' + q.text;
        ui.preview.hidden = false;
    }

    function setRunningUI(on) {
        if (!ui) return;
        ui.btnRun.hidden = on;
        ui.btnStop.hidden = !on;
        ui.btnRun.disabled = on;
        ui.btnAsk.disabled = on;
        ui.btnFill.disabled = on || !lastA;
    }

    /* =====================================================================
     * 11. 交互流程
     * =================================================================== */
    function requireKey() {
        if (getKey()) return true;
        setStatus('还没有 API Key：展开「设置」填一个，或先粘贴到页面', 'err');
        ui.cfgBox.open = true;
        return false;
    }

    async function askOne() {
        if (!requireKey()) return;
        try {
            setStatus('正在识别题目…', 'info');
            const qs = await waitQuestions(4000);
            const q = pickCurrent(qs);
            if (!q) { setStatus('没识别到题目：把题目滚动到屏幕中间再试', 'warn'); showPreview(null); return; }
            if (qs.length > 1) setStatus('本页 ' + qs.length + ' 题，只取当前这道…', 'info');
            showPreview(q);
            setStatus('已识别（' + q.type + '），请求 ' + cfg.model + ' …', 'info');
            setAnswer('请求中…', true);
            const a = await getAnswer(q);
            if (!a) { setAnswer('模型没有返回内容', true); setStatus('返回为空', 'warn'); return; }
            lastQ = q; lastA = a;
            setAnswer(a, false);
            ui.btnFill.disabled = false;
            ui.btnCopy.disabled = false;
            setStatus('答案已返回 · 核对后再交卷', 'ok');
            if (sw.fill) await fillLast();
        } catch (e) {
            const msg = (e && e.message) || String(e);
            setAnswer('❌ ' + msg, true);
            setStatus(msg, 'err');
        }
    }

    async function fillLast() {
        if (!lastQ || !lastA) { setStatus('请先取答案', 'warn'); return null; }
        setStatus('正在填入…', 'info');
        const r = await applyAnswer(lastQ, lastA);
        if (!r) { setStatus('填入超时', 'err'); return null; }
        if (!r.total) setStatus('答案已返回，但这道题没找到可填控件', 'warn');
        else if (!r.filled) setStatus('没能填入：' + (r.note || '控件结构不匹配'), 'warn');
        else setStatus('已填入 ' + r.filled + ' / ' + r.total + ' 处 · 请核对后再提交', 'ok');
        return r;
    }

    async function copyAnswer() {
        const text = lastA || '';
        if (!text) { setStatus('还没有答案可复制', 'warn'); return; }
        try { await navigator.clipboard.writeText(text); setStatus('已复制', 'ok'); return; } catch (e) {}
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            setStatus('已复制', 'ok');
        } catch (e) { setStatus('复制失败，请手动选中', 'err'); }
    }

    function startRun() {
        if (running) return;
        if (!requireKey()) return;
        if (!sw.fill && !sw.next) { setStatus('两个开关都关着，没什么可做的', 'warn'); return; }
        running = true;
        const t = ++abortToken;
        setRunningUI(true);
        loop(t);
    }

    function stopRun(msg) {
        if (!running) return;
        engine.stop();
        setRunningUI(false);
        setStatus(msg || '已停止', 'warn');
        window.__autoModeRunning = false;
    }

    /** 一轮：本页所有题 → 作答 → 填入 →（可选）提交 →（可选）翻页 */
    async function stepOnce(t) {
        const qs = await waitQuestions(8000);
        if (!qs.length) { setStatus('没识别到题目，已停止', 'warn'); return false; }
        if (!engine.alive(t)) return false;

        const total = qs.length;
        let filled = 0;
        let failed = 0;
        let lastErr = '';

        showPreview(qs[0]);
        setStatus('本页 ' + total + ' 题，开始作答…', 'info');

        for (let i = 0; i < qs.length; i++) {
            if (!engine.alive(t)) return false;
            const q = qs[i];
            lastQ = q;
            if (q.text.replace(/\s+/g, '').length < 25 && !q.passage) {
                failed++;
                lastErr = '只读到题目开头，正文可能被折叠';
                continue;
            }
            setStatus('第 ' + (i + 1) + ' / ' + total + ' 题：请求 ' + cfg.model + ' …', 'info');

            let a = '';
            try { a = await getAnswer(q); } catch (e) { lastErr = (e && e.message) || String(e); }
            if (!engine.alive(t)) return false;
            if (!a) { failed++; lastErr = lastErr || '模型没给出可用答案'; continue; }

            lastA = a;
            setAnswer(a, false);
            ui.btnCopy.disabled = false;
            if (!sw.fill) continue;

            const r = await applyAnswer(q, a);
            if (!engine.alive(t)) return false;
            if (r && r.filled) { filled++; ui.btnFill.disabled = false; }
            else { failed++; lastErr = (r && r.note) || lastErr; }
        }

        if (!sw.fill) {
            setStatus('答案已返回（未开启自动填答）', 'ok');
            return false;
        }
        if (!filled) {
            setStatus('这页一道题也没填上' + (lastErr ? '：' + lastErr : '：页面结构可能不匹配'), 'err');
            return false;
        }

        if (failed) {
            setStatus('已填 ' + filled + ' / ' + total + ' 题，还有 ' + failed + ' 题没填上，已暂停：核对后再交', 'warn');
            return false;
        }

        setStatus('已填 ' + filled + ' / ' + total + ' 题', 'ok');

        if (!sw.submit && !sw.next) {
            setStatus('已填好，请核对后自行提交', 'ok');
            return false;
        }

        const sig = questionSignature();

        if (sw.submit) {
            if (!engine.alive(t)) { setStatus('已停止（未提交）', 'warn'); return false; }
            const btn = findSubmitButton();
            if (!btn) { setStatus('没找到「提交」按钮，已停止', 'warn'); return false; }
            setStatus('正在提交…', 'info');
            try { btn.click(); } catch (e) {}
            const ok = await confirmDialog(4000);
            setStatus(ok ? '已提交' : '已点提交（未出现确认框，可能需要手动确认）', ok ? 'ok' : 'warn');
            if (!ok) return false;
        }

        if (!sw.next) return false;
        if (!engine.alive(t)) { setStatus('已停止', 'warn'); return false; }

        // 提交后有的页面会自动换题，先等一会儿
        const changed = await waitSignatureChange(sig, sw.submit ? 6000 : 1500);
        if (changed) return true;

        const next = findNextButton();
        if (!next) { setStatus('没有下一题按钮，已停止', 'warn'); return false; }
        setStatus('进入下一题…', 'info');
        try { next.click(); } catch (e) {}
        const moved = await waitSignatureChange(sig, 10000);
        if (!moved) setStatus('点了下一题但页面没变化', 'warn');
        return moved;
    }

    async function loop(t) {
        let count = 0;
        try {
            while (engine.alive(t)) {
                const more = await stepOnce(t);
                if (!engine.alive(t)) break;
                if (!more) break;
                count++;
                if (count > 60) { setStatus('已连续处理 60 页，自动停止', 'warn'); break; }
                await sleep(800);
            }
        } catch (e) {
            if (engine.alive(t)) setStatus('出错：' + ((e && e.message) || e), 'err');
        } finally {
            if (engine.alive(t)) {
                engine.stop();
                setRunningUI(false);
            }
        }
    }

    /* =====================================================================
     * 12. 启动
     * =================================================================== */
    if (!IS_TOP) {
        installFrameAgent();
        return;
    }

    // 脚本可能在 document-start 注入（body 还没解析出来），等 body 就绪再挂面板
    function whenBodyReady(fn) {
        if (document.body) return fn();
        const obs = new MutationObserver(() => {
            if (document.body) { obs.disconnect(); fn(); }
        });
        try { obs.observe(document.documentElement, { childList: true, subtree: true }); } catch (e) {}
        setTimeout(() => { if (document.body) { obs.disconnect(); fn(); } }, 8000);
    }

    whenBodyReady(() => {
        try {
            mountUI();
            setStatus(getKey() ? '就绪 · 点「开始处理本页」' : '首次使用：先在「设置」里填 API Key', getKey() ? 'info' : 'warn');
        } catch (e) {
            console.error('[UC5] 面板挂载失败', e);
        }
    });

    window.addEventListener('keydown', (e) => {
        if (!e.altKey || e.ctrlKey || e.metaKey) return;
        const k = (e.key || '').toLowerCase();
        if (k === 'q') { e.preventDefault(); askOne(); }
        else if (k === 's') { e.preventDefault(); running ? stopRun() : startRun(); }
        else if (k === 'f') { e.preventDefault(); fillLast(); }
    });

    // 供调试/控制台使用
    window.__UC5_DEBUG = {
        extract: () => waitQuestions(1500).then((qs) => pickCurrent(qs) || null),
        extractAll: () => waitQuestions(1500),
        fill: (a) => fillLast(a),
        fillAll: () => { running = true; const t = abortToken; return stepOnce(t).finally(() => { running = false; }); },
        ask: (i) => {
            const q = findQuestionsLocal()[i];
            if (!q) return Promise.resolve('NO_Q');
            return getAnswer(q).then((a) => 'OK:' + a).catch((e) => 'ERR:' + ((e && e.message) || e));
        },
        fillOne: (i, ans) => {
            const qs = findQuestionsLocal();
            return applyAnswer(qs[i], ans);
        },
        fillAllWith: (letters) => {
            const qs = findQuestionsLocal();
            let n = 0;
            return Promise.all(qs.map((q, i) =>
                applyAnswer(q, letters[i % letters.length]).then((r) => { if (r && r.filled) n++; })
            )).then(() => ({ total: qs.length, filled: n }));
        },
        setAnswer: (a) => { lastA = a; ui.btnFill.disabled = false; setAnswer(a, false); },
        setSwitch: (k, v) => {
            sw[k] = !!v; saveSw();
            const map = { fill: ui.swFill, submit: ui.swSubmit, next: ui.swNext };
            if (map[k]) map[k].checked = !!v;
        },
        cfg: () => cfg,
        check: (raw) => {
            const q = lastQ || findQuestionsLocal()[0];
            const n = q && q.options ? q.options.length : 0;
            return {
                type: q && q.type,
                opts: n,
                blanks: q && q.blanks,
                fit: answerFitsOptions(q, raw),
                refusal: looksLikeRefusal(raw),
                bare: looksLikeBareLetter(raw),
                idx: lettersToIndexes(raw, n || 4),
                raw: raw,
            };
        },
        probe: () => ({
            submit: (findSubmitButton() ? textOf(findSubmitButton()) : null),
            next: (findNextButton() ? textOf(findNextButton()) : null),
            modals: document.querySelectorAll('.ant-modal-wrap').length,
        }),
    };
})();

