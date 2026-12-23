// ==UserScript==
// @name         UJSCOURSE · 江苏大学自动评教
// @namespace    https://github.com/zhengge6/UJSCOURSE
// @version      3.3.6
// @author       Zheng
// @description  江苏大学 MyCOS 评教助手：自动填写、提交与下一课程；好评混搭；可靠跨标签波次并发（防重入/防重复计数）。
// @license      All Rights Reserved
// @icon         https://ts3.tc.mm.bing.net/th/id/ODF.OBdTb_bnewqEd7HjDCi4mg?w=32&h=32&qlt=90&pcl=fffffa&o=6&pid=1.2
// @match        *://*.edu.cn/*
// @match        *://*.mycospxk.com/*
// @updateURL    https://raw.githubusercontent.com/zhengge6/UJSCOURSE/main/auto.user.js
// @downloadURL  https://raw.githubusercontent.com/zhengge6/UJSCOURSE/main/auto.user.js
// @supportURL   https://github.com/zhengge6/UJSCOURSE/issues
// @homepageURL  https://github.com/zhengge6/UJSCOURSE
// @require      https://cdn.jsdelivr.net/npm/jquery@3.7.1/dist/jquery.min.js
// @run-at       document-end
// @grant        GM_openInTab
// @grant        unsafeWindow
// @connect      raw.githubusercontent.com
// ==/UserScript==

(function ($) {
  'use strict';

  const VERSION = '3.3.6';
  const PANEL_ID = 'ujs-auto-review-panel';

  // Tab-local state
  const STORAGE_KEY = 'ujs_auto_review_state_v34';
  // Cross-tab shared state
  const LS_DONE = 'ujs_ar_done_v32'; // 保留旧 key，延续累计门数
  const LS_DONE_URLS = 'ujs_ar_done_urls_v34';
  const LS_CONC = 'ujs_ar_conc_v34';
  const LS_STOP = 'ujs_ar_stop_v34';
  const LS_QUEUE = 'ujs_ar_queue_v34';

  const config = {
    // 语义档位只允许最正面 / 次正面，禁止一般及差评
    strongRatio: 0.35,
    strongMaxRatio: 0.5,
    minGoodCount: 1,
    checkbox: true,
    comments: [
      '课程内容充实，讲解清楚，收获较大。',
      '老师认真负责，课堂节奏合适。',
      '整体满意度较高，希望继续保持。',
      '内容易懂，互动较好，总体满意。',
      '授课条理清晰，学习收获明显。'
    ],
    delayTabSettle: 200,
    delayAfterFill: 450,
    delayAfterSubmit: 1400,
    delayNav: 1000,
    delayCollectBack: 500,
    concurrency: 2,
    workerPollMs: 1200,
    workerTimeoutMs: 90000,
    buttonClass: '--lcandy2-mycos-auto-review',
    reviewModalElement: 'div.ant-modal-body',
    buttonParents: [
      'div[class*="submitContext"]',
      'div.ant-tabs-nav-scroll',
      'div.ant-tabs-nav-wrap',
      'div[class*="AnswerFinalEvaluate"][class*="top"]',
      'div[class*="index__answer"]',
      'main',
      'body'
    ]
  };

  // In-memory single-flight guards (prevent SPA re-entrancy inside the same tab)
  let runToken = 0;
  let activeLoop = false;
  let isCollecting = false;
  let routeTimer = null;
  let observerTimer = null;
  const handledWorkerKeys = new Set();

  class StopError extends Error {
    constructor(msg = '已停止') {
      super(msg);
      this.name = 'StopError';
    }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...args) => console.log('[UJS Auto Review]', ...args);
  const warn = (...args) => console.warn('[UJS Auto Review]', ...args);
  const getRnd = (min, max) => Math.floor(Math.random() * (max + 1 - min)) + min;

  // --- Storage helpers ---
  const readJSON = (store, key, fallback) => {
    try {
      const raw = store.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  };
  const writeJSON = (store, key, val) => {
    try {
      store.setItem(key, JSON.stringify(val));
    } catch (e) {
      warn('存储写入失败:', key, e);
    }
  };

  const loadState = () => readJSON(sessionStorage, STORAGE_KEY, {});
  const saveState = (patch) => {
    const next = Object.assign(loadState(), patch, { updatedAt: Date.now() });
    writeJSON(sessionStorage, STORAGE_KEY, next);
    return next;
  };

  const isGlobalStopped = () => localStorage.getItem(LS_STOP) === '1';
  const setGlobalStopped = (stopped) => {
    if (stopped) localStorage.setItem(LS_STOP, '1');
    else localStorage.removeItem(LS_STOP);
  };

  const assertActive = (token) => {
    if (token !== runToken || isGlobalStopped() || loadState().stop) {
      throw new StopError('任务已停止');
    }
  };

  const getSavedConcurrency = () => {
    const raw = Number(localStorage.getItem(LS_CONC) || config.concurrency);
    return Math.min(5, Math.max(1, Number.isFinite(raw) ? raw : config.concurrency));
  };
  const setSavedConcurrency = (v) => {
    const c = Math.min(5, Math.max(1, Number(v) || 1));
    config.concurrency = c;
    localStorage.setItem(LS_CONC, String(c));
    saveState({ concurrency: c });
    return c;
  };

  const getDoneCount = () => Number(localStorage.getItem(LS_DONE) || 0) || 0;
  const getDoneUrls = () => {
    const arr = readJSON(localStorage, LS_DONE_URLS, []);
    return Array.isArray(arr) ? arr : [];
  };
  const markUrlDoneOnce = (canonicalUrl) => {
    const urls = getDoneUrls();
    if (urls.includes(canonicalUrl)) {
      return { bumped: false, total: getDoneCount() };
    }
    urls.push(canonicalUrl);
    // 最多保留最近 500 条去重记录
    if (urls.length > 500) urls.splice(0, urls.length - 500);
    writeJSON(localStorage, LS_DONE_URLS, urls);
    const total = getDoneCount() + 1;
    localStorage.setItem(LS_DONE, String(total));
    return { bumped: true, total };
  };

  const loadQueue = () => readJSON(localStorage, LS_QUEUE, null);
  const saveQueue = (q) => {
    if (!q) localStorage.removeItem(LS_QUEUE);
    else writeJSON(localStorage, LS_QUEUE, Object.assign({}, q, { updatedAt: Date.now() }));
  };
  const updateQueueItem = (runId, url, status, extra = {}) => {
    const q = loadQueue();
    if (!q || (runId && q.runId !== runId)) return null;
    q.items = q.items || {};
    q.items[url] = Object.assign({}, q.items[url], { status, updatedAt: Date.now() }, extra);
    saveQueue(q);
    return q;
  };

  // --- URL helpers ---
  const pageKind = (href = location.href) => {
    if (/#\/my-task\/answer\//.test(href)) return 'answer';
    if (/#\/my-task\/details\//.test(href)) return 'details';
    if (/#\/my-task\/main\//.test(href)) return 'main';
    return 'other';
  };

  const getHashQueryParam = (name, href = location.href) => {
    const hashIdx = href.indexOf('#');
    if (hashIdx < 0) return null;
    const hash = href.slice(hashIdx);
    const qIdx = hash.indexOf('?');
    if (qIdx < 0) return null;
    const params = new URLSearchParams(hash.slice(qIdx + 1));
    return params.get(name);
  };

  const stripControlParams = (href) => {
    const hashIdx = href.indexOf('#');
    if (hashIdx < 0) return href;
    const base = href.slice(0, hashIdx);
    const hash = href.slice(hashIdx);
    const qIdx = hash.indexOf('?');
    if (qIdx < 0) return base + hash;
    const hashPath = hash.slice(0, qIdx);
    const params = new URLSearchParams(hash.slice(qIdx + 1));
    params.delete('ujs_auto');
    params.delete('ujs_run');
    const qs = params.toString();
    return base + hashPath + (qs ? `?${qs}` : '');
  };

  const appendHashParams = (href, kv) => {
    const clean = stripControlParams(href);
    const hashIdx = clean.indexOf('#');
    if (hashIdx < 0) return clean;
    const base = clean.slice(0, hashIdx);
    const hash = clean.slice(hashIdx);
    const qIdx = hash.indexOf('?');
    const hashPath = qIdx >= 0 ? hash.slice(0, qIdx) : hash;
    const params = new URLSearchParams(qIdx >= 0 ? hash.slice(qIdx + 1) : '');
    Object.keys(kv).forEach((k) => params.set(k, kv[k]));
    return `${base}${hashPath}?${params.toString()}`;
  };

  // --- UI status ---
  const setStatus = (text) => {
    const $s = $(`#${PANEL_ID} .ujs-status`);
    if ($s.length && $s.text() !== text) $s.text(text);
    saveState({ statusText: text });
    log(text);
  };

  const waitFor = async (fn, timeout = 15000, step = 250, token = null) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (token !== null) assertActive(token);
      const v = fn();
      if (v) return v;
      await sleep(step);
    }
    return null;
  };

  // --- Form helpers ---
  const fillInput = (element, value) => {
    const proto = element.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    nativeSetter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const isNegativeAnchor = (t) =>
    /非常不|非常差|不满意|^差$|^不$|不同意/.test(t);
  const isStrongPositive = (t) =>
    /非常好|非常同意|非常满意/.test(t) && !/非常不/.test(t);
  const isSoftPositive = (t) => /^好$|^同意$|^满意$/.test(t);

  const rankOptions = (texts) => {
    const n = texts.length;
    const positions = { strong: -1, good: -1 };
    texts.forEach((t, idx) => {
      if (isStrongPositive(t)) positions.strong = idx;
      else if (isSoftPositive(t)) positions.good = idx;
    });
    if (positions.strong < 0 || positions.good < 0) {
      const first = texts[0] || '';
      const last = texts[n - 1] || '';
      const badFirst = isNegativeAnchor(first) || isStrongPositive(last);
      if (badFirst) {
        if (positions.strong < 0) positions.strong = n - 1;
        if (positions.good < 0) positions.good = Math.max(0, n - 2);
      } else {
        if (positions.strong < 0) positions.strong = 0;
        if (positions.good < 0) positions.good = Math.min(1, n - 1);
      }
    }
    return positions;
  };

  const getActivePane = () => {
    const $active = $('.ant-tabs-tabpane-active');
    if ($active.length) return $active.first();
    const $form = $('main form');
    if ($form.length) return $form.first();
    return $('main').first().length ? $('main').first() : $('body');
  };

  const clickControlOnce = ($wrapper, inputSelector) => {
    const input = $wrapper.find(inputSelector)[0];
    if (input) {
      if (input.disabled) return false;
      input.click();
      return true;
    }
    $wrapper.trigger('click');
    return true;
  };

  const isSubmittedIn = ($scope) => {
    const $btns = $scope.find('button');
    return $btns.toArray().some((el) => {
      const t = ($(el).text() || '').replace(/\s+/g, '');
      return t === '已提交';
    });
  };

  const findSubmitButtonIn = ($scope) => {
    const $btns = $scope.find('button.ant-btn-primary, button');
    return $btns
      .filter((_, el) => !$(el).hasClass(config.buttonClass))
      .filter((_, el) => {
        const t = ($(el).text() || '').replace(/\s+/g, '');
        return (t === '提交' || t === '确认提交' || t === '提交评价') && !el.disabled;
      });
  };

  /** 好评混搭：只要好评，不全满分，无差评 */
  const seleRadio = ($scope) => {
    const $groups = $scope.find('.ant-radio-group');
    const total = $groups.length;
    if (!total) return false;

    let strongBudget = Math.floor(total * config.strongRatio);
    const strongCap = Math.floor(total * config.strongMaxRatio);
    strongBudget = Math.min(strongBudget, Math.max(0, strongCap));
    if (total - strongBudget < config.minGoodCount) {
      strongBudget = Math.max(0, total - config.minGoodCount);
    }

    const strongSlots = new Set();
    while (strongSlots.size < strongBudget) {
      strongSlots.add(getRnd(0, total - 1));
    }

    let clicked = 0;
    $groups.each((qi, group) => {
      const $options = $(group).find('.ant-radio-wrapper');
      if (!$options.length) return;
      const texts = $options.map((_, el) => $(el).text().trim()).get();
      const pos = rankOptions(texts);
      const useStrong = strongSlots.has(qi);
      const domIdx = useStrong ? pos.strong : pos.good;
      const $target = $options.eq(domIdx);
      if (clickControlOnce($target, 'input.ant-radio-input, input[type="radio"]')) {
        const input = $target.find('input.ant-radio-input, input[type="radio"]')[0];
        if (input && !input.checked && !input.disabled) {
          input.click();
        }
        clicked++;
        log(`[单选] #${qi + 1} → ${texts[domIdx]}`);
      }
    });
    return clicked > 0;
  };

  const seleCheckbox = ($scope, checkAll) => {
    let hit = false;
    $scope.find('.ant-checkbox-group').each((_, group) => {
      $(group).find('.ant-checkbox-wrapper').each((__, wrap) => {
        const $wrap = $(wrap);
        const input = $wrap.find('input.ant-checkbox-input, input[type="checkbox"]')[0];
        if (input && input.disabled) return;
        const checked = input
          ? Boolean(input.checked)
          : $wrap.find('.ant-checkbox-checked').length > 0;
        if ((checkAll && !checked) || (!checkAll && checked)) {
          if (clickControlOnce($wrap, 'input.ant-checkbox-input, input[type="checkbox"]')) {
            hit = true;
          }
        }
      });
    });
    return hit;
  };

  const fillComments = ($scope) => {
    const list = config.comments.filter(Boolean);
    if (!list.length) return false;
    let hit = false;
    $scope.find('textarea.ant-input, textarea').each((_, el) => {
      if (el.disabled || el.readOnly) return;
      fillInput(el, list[getRnd(0, list.length - 1)]);
      hit = true;
    });
    return hit;
  };

  const fillCurrentForm = ($scope = getActivePane()) => {
    log(seleRadio($scope) ? '单选已填（好评混搭）' : '无可用单选');
    log(seleCheckbox($scope, config.checkbox) ? '多选已处理' : '无多选');
    log(fillComments($scope) ? '文本已填' : '无可用文本');
  };

  const teacherTabs = () =>
    $('.ant-tabs-tab').filter((_, el) => {
      const text = ($(el).text() || '').trim();
      return text && !/进行中|已结束|未完成|已完成|全部/.test(text);
    });

  const waitForTabPaneReady = async ($tab, expectedIndex = -1, token = null) => {
    const controlsId = $tab.attr('aria-controls');
    const ready = await waitFor(() => {
      const isSelected =
        $tab.attr('aria-selected') === 'true' || $tab.hasClass('ant-tabs-tab-active');
      if (!isSelected) return false;
      let $pane = controlsId
        ? $(`#${CSS.escape(controlsId)}`)
        : $('.ant-tabs-tabpane-active').first();
      if (!$pane.length) return false;
      if (!controlsId && expectedIndex >= 0) {
        const $allPanes = $('.ant-tabs-tabpane');
        if ($allPanes.length > expectedIndex && !$allPanes.eq(expectedIndex).hasClass('ant-tabs-tabpane-active')) {
          return false;
        }
        if ($allPanes.length > expectedIndex) {
          $pane = $allPanes.eq(expectedIndex);
        }
      }
      if (
        $pane.find('.ant-radio-group, .ant-checkbox-group, textarea').length > 0 ||
        isSubmittedIn($pane) ||
        findSubmitButtonIn($pane).length > 0
      ) {
        return $pane;
      }
      return false;
    }, 10000, 150, token);
    if (ready) await sleep(config.delayTabSettle);
    return ready || getActivePane();
  };

  const clickEnabledModalConfirm = (pattern) => {
    let clicked = false;
    $(config.reviewModalElement).each((_, body) => {
      const text = ($(body).text() || '');
      if (!pattern.test(text)) return;
      const $btn = $(body).find('button').filter((__, b) => {
        if (b.disabled) return false;
        const t = ($(b).text() || '').replace(/\s+/g, '');
        return /^(确定|知道了|关闭|开始|我知道)$/.test(t);
      });
      if ($btn.length) {
        $btn.first()[0].click();
        clicked = true;
      }
    });
    return clicked;
  };

  const getActiveTeacherTabIndex = () => {
    const $tabs = teacherTabs();
    for (let i = 0; i < $tabs.length; i++) {
      const el = $tabs[i];
      if (el.getAttribute('aria-selected') === 'true' || el.classList.contains('ant-tabs-tab-active')) {
        return i;
      }
    }
    return -1;
  };

  const submitPane = async ($pane, token = null, expectedTabIndex = -1) => {
    if (isSubmittedIn($pane)) return 'already';
    if (token !== null) assertActive(token);
    await sleep(config.delayAfterFill);
    if (token !== null) assertActive(token);
    if (isSubmittedIn($pane)) return 'already';

    const $btn = findSubmitButtonIn($pane);
    let targetBtn = null;
    if ($btn.length) {
      targetBtn = $btn.first()[0];
    } else {
      const $outer = findSubmitButtonIn($('main'));
      if (!$outer.length) {
        if (isSubmittedIn($('main'))) return 'already';
        throw new Error('未找到可点击的提交按钮');
      }
      targetBtn = $outer.first()[0];
    }
    targetBtn.click();

    let sawSuccessModal = false;
    const ok = await waitFor(() => {
      // 1) 提交说明倒计时确认框：等到「确定」解除 disabled 后立即点击
      clickEnabledModalConfirm(/提交说明|确认提交|无法修改/);
      // 2) 提交成功弹窗：点「确定」（切勿点「下一门课程」导致子标签跑偏）
      if (clickEnabledModalConfirm(/提交成功|评价成功/)) {
        sawSuccessModal = true;
        return 'success-modal';
      }
      // 3) 当前 Tab 变成「已提交」
      if (isSubmittedIn($pane)) return 'submitted-in-pane';
      // 4) 多教师模式下，MyCOS 4.9.0 提交后可能自动切到下一个教师 Tab
      if (expectedTabIndex >= 0) {
        const curIdx = getActiveTeacherTabIndex();
        if (curIdx >= 0 && curIdx !== expectedTabIndex) return 'auto-advanced';
      }
      // 5) 单教师兜底
      if (teacherTabs().length <= 1 && isSubmittedIn($('main'))) return 'submitted-main';
      return false;
    }, 20000, 250, token);

    // 再清一次可能刚弹出的「提交成功」框
    await sleep(300);
    if (clickEnabledModalConfirm(/提交成功|评价成功/)) {
      sawSuccessModal = true;
      await sleep(250);
    }
    if (!ok && !sawSuccessModal) throw new Error('提交后未出现「已提交」');
    return 'submitted';
  };

  /**
   * 填充当前课程的所有教师 Tab。
   * 返回 { tabCount, submittedAny, allAlreadySubmitted }
   */
  const fillAndMaybeSubmitAllTeachers = async (shouldSubmit, token = null) => {
    await waitFor(
      () =>
        $('.ant-radio-group').length > 0 ||
        isSubmittedIn(getActivePane()) ||
        isSubmittedIn($('main')),
      12000,
      250,
      token
    );

    const $tabs = teacherTabs();
    const count = $tabs.length || 1;
    let filledCount = 0;
    let submittedCount = 0;
    let alreadyCount = 0;

    if ($tabs.length <= 1) {
      const $pane = getActivePane();
      if (isSubmittedIn($pane)) {
        alreadyCount = 1;
        log('当前问卷已提交，跳过填充');
      } else {
        fillCurrentForm($pane);
        filledCount = 1;
        if (shouldSubmit) {
          const res = await submitPane($pane, token);
          if (res === 'submitted') submittedCount++;
          else alreadyCount++;
        }
      }
      return { tabCount: 1, filledCount, submittedCount, alreadyCount };
    }

    // 多教师单遍处理：切到某教师 Tab → 填完 → 若该 Tab 自带「提交」则立刻提交，
    // 防止 MyCOS 4.9.0 切 Tab 时卸载未提交表单导致状态丢失（出现「题目为必答题」）
    for (let i = 0; i < $tabs.length; i++) {
      if (token !== null) assertActive(token);
      const $tab = teacherTabs().eq(i);
      const label = ($tab.text() || '').trim();
      $tab.trigger('click');
      const $pane = await waitForTabPaneReady($tab, i, token);
      log(`教师 Tab (${i + 1}/${$tabs.length}): ${label}`);

      if (isSubmittedIn($pane)) {
        alreadyCount++;
        log(`教师 Tab 已提交，跳过: ${label}`);
        continue;
      }
      fillCurrentForm($pane);
      filledCount++;

      // 校验单选是否都已选中（应对偶发 React 丢失点击）
      const missingGroups = $pane.find('.ant-radio-group').filter((_, g) => {
        return $(g).find('input[type="radio"]:checked').length === 0;
      });
      if (missingGroups.length > 0) {
        log(`发现 ${missingGroups.length} 题未选中，重试填充一次`);
        missingGroups.each((_, g) => {
          const $opts = $(g).find('.ant-radio-wrapper');
          const texts = $opts.map((__, el) => $(el).text().trim()).get();
          const pos = rankOptions(texts);
          clickControlOnce($opts.eq(pos.good), 'input.ant-radio-input, input[type="radio"]');
        });
      }

      if (shouldSubmit && findSubmitButtonIn($pane).length > 0) {
        const res = await submitPane($pane, token, i);
        if (res === 'submitted') {
          submittedCount++;
          log(`教师 Tab 提交成功: ${label}`);
        } else {
          alreadyCount++;
        }
        await sleep(350);
      }
    }

    // 兜底：若提交按钮不在 tabpane 内部（单一整课提交按钮的旧模板）
    if (shouldSubmit && filledCount > 0 && submittedCount === 0) {
      const $outer = findSubmitButtonIn($('main'));
      if ($outer.length > 0) {
        const res = await submitPane(getActivePane(), token);
        if (res === 'submitted') submittedCount++;
        else alreadyCount++;
      }
    }

    return { tabCount: count, filledCount, submittedCount, alreadyCount };
  };

  const dismissNoiseModals = () => {
    $(config.reviewModalElement).each((_, body) => {
      const text = ($(body).text() || '');
      // 提交说明倒计时确认框与提交成功弹窗统一由 submitPane() 精准处理，
      // 防止 MutationObserver 在倒计时期间误点取消或关闭按钮
      if (/提交说明|确认提交|无法修改|提交成功|评价成功/.test(text)) return;
      if (!/须知|说明|提示|知道了|开始评价|微信公众号|关注/.test(text)) return;
      const $btn = $(body).find('button').filter((__, b) => {
        if (b.disabled) return false;
        const t = ($(b).text() || '').replace(/\s+/g, '');
        const aria = ($(b).attr('aria-label') || '').replace(/\s+/g, '');
        if (/下一门|下一课|取消/.test(t)) return false;
        return /^(知道了|确定|关闭|开始|我知道|Close)$/.test(t) || /Close/.test(aria) || $(b).hasClass('ant-modal-close');
      });
      if ($btn.length) $btn.first()[0].click();
      else if (/微信公众号|关注/.test(text)) $(body).closest('.ant-modal-wrap').find('.ant-modal-close').trigger('click');
    });
    $('.ant-modal-close').each((_, el) => {
      const wrap = $(el).closest('.ant-modal-wrap');
      if (/微信公众号|关注/.test(wrap.text() || '')) $(el).trigger('click');
    });
  };

  const clickNextCourse = () => {
    const $btn = $('button').filter((_, el) => /下一课程/.test(($(el).text() || '')) && !el.disabled);
    if (!$btn.length) return false;
    $btn.first().trigger('click');
    return true;
  };

  /** 精准获取列表页中待评价的「评价」入口（兼容 MyCOS 4.9.0 table tbody tr） */
  const clickEvalSpans = (root = document) => {
    const $rows = $(root).find('table tbody tr');
    if ($rows.length) {
      return $rows
        .filter((_, tr) => !/已完成|已结束/.test(($(tr).text() || '')))
        .find('span, button, a')
        .filter((_, el) => ($(el).text() || '').trim() === '评价');
    }
    return $(root)
      .find('span[class*="edit"], td span, button, a')
      .filter((_, el) => ($(el).text() || '').trim() === '评价');
  };

  const isCurrentCourseFullySubmitted = () => {
    const $pane = getActivePane();
    return isSubmittedIn($pane) && teacherTabs().length <= 1;
  };

  /** 单页：填完全部教师并提交（URL 级去重，杜绝重复计数） */
  const runAnswerOnce = async (token = null) => {
    dismissNoiseModals();
    const canonical = stripControlParams(location.href);
    if (isCurrentCourseFullySubmitted()) {
      setStatus('本课已提交，跳过');
      return { skipped: true, submitted: false, canonical };
    }

    const res = await fillAndMaybeSubmitAllTeachers(true, token);
    if (res.submittedCount > 0) {
      const counted = markUrlDoneOnce(canonical);
      setStatus(`提交成功（${res.tabCount} 教师），累计 ${counted.total} 门`);
      return { skipped: false, submitted: true, bumped: counted.bumped, canonical };
    }
    if (res.alreadyCount > 0 && res.filledCount === 0) {
      setStatus('本课此前已提交，跳过');
      return { skipped: true, submitted: false, canonical };
    }
    setStatus(`已处理 ${res.tabCount} 教师`);
    return { skipped: false, submitted: false, canonical };
  };

  /** 串行全自动：当前答卷 → 下一课程 循环 */
  const runFullAutoAnswerLoop = async (token) => {
    if (activeLoop) {
      log('已有任务在运行，忽略重复启动 runFullAutoAnswerLoop');
      return;
    }
    activeLoop = true;
    saveState({ running: true, mode: 'full', stop: false });
    setStatus('串行全自动运行中…');
    try {
      while (true) {
        assertActive(token);
        if (pageKind() !== 'answer') break;
        dismissNoiseModals();
        await runAnswerOnce(token);
        await sleep(config.delayAfterSubmit);
        assertActive(token);

        const hrefBefore = location.href;
        if (!clickNextCourse()) {
          setStatus('没有「下一课程」，返回任务列表…');
          saveState({ running: true, phase: 'after-batch' });
          const $back = $('a, button, span').filter((_, el) =>
            /任务详情|过程评价|任务列表|专项评价|返回/.test(($(el).text() || '').trim())
          );
          if ($back.length) $back.first().trigger('click');
          else history.back();
          await sleep(config.delayNav);
          break;
        }
        const changed = await waitFor(() => location.href !== hrefBefore, 10000, 250, token);
        if (!changed) break;
        await sleep(config.delayNav);
      }
    } catch (e) {
      if (e instanceof StopError) {
        setStatus('已停止');
      } else {
        setStatus(`出错：${e.message || e}`);
        saveState({ running: false, lastError: String(e.message || e) });
      }
    } finally {
      activeLoop = false;
    }
  };

  /** 在 details 页串行采集所有未评课程的 answer URL（加 isCollecting 锁阻断 onRoute 重入） */
  const collectAnswerUrlsFromDetails = async (token) => {
    isCollecting = true;
    const urls = [];
    try {
      await waitFor(() => clickEvalSpans().length > 0, 10000, 250, token);
      const total = clickEvalSpans().length;
      if (!total) return urls;

      for (let i = 0; i < total; i++) {
        assertActive(token);
        // 每次回到 details 后重新获取 DOM 引用
        const onDetails = await waitFor(() => pageKind() === 'details' && clickEvalSpans().length > 0, 8000, 200, token);
        if (!onDetails) break;
        const $now = clickEvalSpans();
        if (!$now.eq(i).length) break;

        const href0 = location.href;
        $now.eq(i).trigger('click');
        const entered = await waitFor(() => pageKind() === 'answer', 8000, 200, token);
        if (entered) {
          const u = stripControlParams(location.href);
          if (!urls.includes(u)) urls.push(u);
          setStatus(`采集中 ${urls.length}/${total}`);
          history.back();
          await waitFor(() => pageKind() === 'details', 8000, 200, token);
          await sleep(config.delayCollectBack);
        } else {
          if (location.href !== href0) history.back();
          await sleep(config.delayCollectBack);
        }
      }
    } finally {
      isCollecting = false;
    }
    return urls;
  };

  /** 协调页：使用 localStorage 共享队列 + GM_openInTab 真正按窗口波次并发 */
  const runCoordinatorQueue = async (urls, concurrency, token) => {
    const runId = `r_${Date.now()}_${getRnd(100, 999)}`;
    const items = {};
    urls.forEach((u) => {
      items[u] = { status: 'pending', openedAt: 0, updatedAt: Date.now() };
    });
    const detailsUrl = location.href;
    saveQueue({
      runId,
      active: true,
      detailsUrl,
      concurrency,
      urls,
      items
    });

    const openWorkerTab = (canonicalUrl) => {
      const link = appendHashParams(canonicalUrl, { ujs_auto: '1', ujs_run: runId });
      try {
        GM_openInTab(link, { active: false, insert: true, setParent: true });
        return true;
      } catch (e) {
        warn('GM_openInTab 调用失败:', e);
        return false;
      }
    };

    try {
      while (true) {
        assertActive(token);
        const q = loadQueue();
        if (!q || q.runId !== runId || !q.active) break;

        const now = Date.now();
        let pending = [];
        let running = [];
        let done = 0;
        let failed = 0;
        let staleWarned = false;

        q.urls.forEach((u) => {
          const it = q.items[u] || { status: 'pending' };
          if (it.status === 'done') {
            done++;
          } else if (it.status === 'failed') {
            failed++;
          } else if (it.status === 'running' || it.status === 'opening') {
            const refTime = it.updatedAt || it.openedAt || now;
            if (now - refTime > config.workerTimeoutMs) {
              updateQueueItem(runId, u, 'failed', { error: '超时' });
              failed++;
            } else {
              if (it.status === 'opening' && now - (it.openedAt || now) > 15000) {
                staleWarned = true;
              }
              running.push(u);
            }
          } else {
            pending.push(u);
          }
        });

        // 补齐并发槽位（逐项写入，避免覆盖 worker 并发更新）
        const slots = Math.max(0, concurrency - running.length);
        let openedNow = 0;
        for (let i = 0; i < Math.min(slots, pending.length); i++) {
          assertActive(token);
          const u = pending[i];
          const ok = openWorkerTab(u);
          if (!ok) {
            setStatus('打开新标签失败，自动回退单页串行模式…');
            const latest = loadQueue();
            if (latest && latest.runId === runId) {
              saveQueue(Object.assign({}, latest, { active: false }));
            }
            return { fallbackSerial: true };
          }
          updateQueueItem(runId, u, 'opening', { openedAt: Date.now() });
          running.push(u);
          openedNow++;
        }

        const left = pending.length - openedNow;
        let msg = `并发 ${concurrency}：完成 ${done}/${q.urls.length} · 进行中 ${running.length} · 待开 ${left}`;
        if (failed > 0) msg += ` · 失败 ${failed}`;
        if (staleWarned) msg += '（有标签未响应，请检查是否被浏览器拦截弹窗）';
        setStatus(msg);

        if (running.length === 0 && left === 0) {
          const latest = loadQueue();
          if (latest && latest.runId === runId) {
            saveQueue(Object.assign({}, latest, { active: false }));
          }
          setStatus(`本批并发完成：成功 ${done}，失败 ${failed}（累计 ${getDoneCount()} 门）`);
          return { fallbackSerial: false, done, failed };
        }

        await sleep(config.workerPollMs);
      }
      return { fallbackSerial: false, done: 0, failed: 0 };
    } finally {
      const q = loadQueue();
      if (q && q.runId === runId && q.active && isGlobalStopped()) {
        saveQueue(Object.assign({}, q, { active: false }));
      }
    }
  };

  /** 课程详情页入口 */
  const runDetailsAuto = async (token) => {
    if (activeLoop) {
      log('已有任务在运行，忽略重复启动 runDetailsAuto');
      return;
    }
    activeLoop = true;
    saveState({ running: true, stop: false });
    try {
      dismissNoiseModals();
      await waitFor(() => clickEvalSpans().length > 0, 10000, 250, token);
      const $evals = clickEvalSpans();
      if (!$evals.length) {
        setStatus('课程列表没有未完成的「评价」入口');
        saveState({ running: false });
        return;
      }

      const concurrency = getSavedConcurrency();
      if (concurrency <= 1 || typeof GM_openInTab !== 'function') {
        setStatus(`串行打开第 1 / ${$evals.length} 门课…`);
        $evals.first().trigger('click');
        const entered = await waitFor(() => pageKind() === 'answer', 10000, 250, token);
        if (!entered) {
          setStatus('未能进入答卷页');
          saveState({ running: false });
          return;
        }
        await sleep(config.delayNav);
        activeLoop = false; // 交给 answer 循环接管
        await runFullAutoAnswerLoop(token);
        return;
      }

      // 并发模式：先加锁采集 URL，再留在协调页派发与监控所有波次
      setStatus(`正在采集课程链接（目标并发 ${concurrency}）…`);
      const urls = await collectAnswerUrlsFromDetails(token);
      assertActive(token);

      if (!urls.length) {
        setStatus('未采到答卷链接，改单页串行模式…');
        const $again = clickEvalSpans();
        if ($again.length) {
          $again.first().trigger('click');
          await waitFor(() => pageKind() === 'answer', 10000, 250, token);
          activeLoop = false;
          await runFullAutoAnswerLoop(token);
        }
        return;
      }

      saveState({ running: true, mode: 'coordinator' });
      const res = await runCoordinatorQueue(urls, concurrency, token);
      if (res && res.fallbackSerial) {
        const $again = clickEvalSpans();
        if ($again.length) {
          $again.first().trigger('click');
          await waitFor(() => pageKind() === 'answer', 10000, 250, token);
          activeLoop = false;
          await runFullAutoAnswerLoop(token);
        }
        return;
      }
      saveState({ running: false, mode: '' });
    } catch (e) {
      if (e instanceof StopError) {
        setStatus('已停止');
      } else {
        setStatus(`出错：${e.message || e}`);
        saveState({ running: false, lastError: String(e.message || e) });
      }
    } finally {
      activeLoop = false;
      isCollecting = false;
    }
  };

  /** 任务主列表入口 */
  const runMainAuto = async (token) => {
    if (activeLoop) {
      log('已有任务在运行，忽略重复启动 runMainAuto');
      return;
    }
    activeLoop = true;
    saveState({ running: true, stop: false });
    try {
      dismissNoiseModals();
      await waitFor(() => clickEvalSpans().length > 0, 10000, 250, token);
      const $evals = clickEvalSpans();
      if (!$evals.length) {
        setStatus('全部问卷已处理完，感谢使用');
        saveState({ running: false });
        return;
      }
      setStatus(`进入问卷 1 / ${$evals.length}`);
      $evals.first().trigger('click');
      const next = await waitFor(
        () => pageKind() === 'details' || pageKind() === 'answer',
        10000,
        250,
        token
      );
      await sleep(config.delayNav);
      activeLoop = false;
      if (pageKind() === 'details' && next) await runDetailsAuto(token);
      else if (pageKind() === 'answer' && next) await runFullAutoAnswerLoop(token);
    } catch (e) {
      if (e instanceof StopError) setStatus('已停止');
      else {
        setStatus(`出错：${e.message || e}`);
        saveState({ running: false, lastError: String(e.message || e) });
      }
    } finally {
      activeLoop = false;
    }
  };

  /** 并发子标签（worker）：每门课严格执行一次，绝不点「下一课程」 */
  const runWorkerOnce = async (runId) => {
    const canonical = stripControlParams(location.href);
    const workerKey = `${runId || 'none'}::${canonical}`;
    if (handledWorkerKeys.has(workerKey) || activeLoop) return;
    handledWorkerKeys.add(workerKey);
    activeLoop = true;

    const myToken = ++runToken;
    saveState({ running: true, stop: false, mode: 'worker', workerKey });
    updateQueueItem(runId, canonical, 'running', { startedAt: Date.now() });

    try {
      assertActive(myToken);
      setStatus('并发子任务：填写并提交当前课程…');
      const res = await runAnswerOnce(myToken);
      updateQueueItem(runId, canonical, 'done', {
        finishedAt: Date.now(),
        submitted: Boolean(res.submitted)
      });
      saveState({ running: false });
      setStatus(res.skipped ? '并发子任务：此前已提交（可关闭）' : '并发子任务完成（可关闭本标签）');
    } catch (e) {
      if (e instanceof StopError) {
        updateQueueItem(runId, canonical, 'failed', { error: '用户停止' });
        setStatus('并发子任务已停止');
      } else {
        updateQueueItem(runId, canonical, 'failed', { error: String(e.message || e) });
        setStatus(`并发子任务失败：${e.message || e}`);
      }
      saveState({ running: false });
    } finally {
      activeLoop = false;
    }
  };

  // --- Controls ---
  const startFullAuto = async () => {
    setGlobalStopped(false);
    const conc = setSavedConcurrency($(`#${PANEL_ID} .ujs-conc`).val() || getSavedConcurrency());
    const myToken = ++runToken;
    saveState({
      running: true,
      stop: false,
      mode: 'full',
      concurrency: conc,
      phase: ''
    });
    dismissNoiseModals();
    const kind = pageKind();
    setStatus(`启动全自动（页面: ${kind}，并发: ${conc}）`);
    try {
      if (kind === 'answer') await runFullAutoAnswerLoop(myToken);
      else if (kind === 'details') await runDetailsAuto(myToken);
      else if (kind === 'main') await runMainAuto(myToken);
      else {
        location.href = `${location.origin}${location.pathname}${location.search}#/my-task/main/UnFinished`;
      }
    } catch (e) {
      if (!(e instanceof StopError)) {
        setStatus(`全自动停止：${e.message || e}`);
      }
      saveState({ running: false });
    }
  };

  const stopFullAuto = () => {
    runToken++;
    setGlobalStopped(true);
    saveState({ running: false, stop: true });
    const q = loadQueue();
    if (q && q.active) saveQueue(Object.assign({}, q, { active: false }));
    setStatus('已停止（全部标签生效）');
  };

  const resetQueueState = () => {
    runToken++;
    setGlobalStopped(false);
    saveQueue(null);
    saveState({ running: false, stop: false, phase: '', mode: '' });
    handledWorkerKeys.clear();
    setStatus(`状态已重置 · 累计 ${getDoneCount()} 门`);
  };

  // --- Panel & buttons ---
  const findButtonParent = () => {
    for (const sel of config.buttonParents) {
      const $el = $(sel).first();
      if ($el.length) return $el;
    }
    return $('body');
  };

  const addAnswerButtons = () => {
    if (pageKind() !== 'answer') {
      $(`button.${config.buttonClass}`).remove();
      return;
    }
    if ($(`button.${config.buttonClass}`).length) return;
    const $parent = findButtonParent();
    const $fill = $(
      `<button type="button" class="ant-btn ant-btn-default ${config.buttonClass}" style="margin-left:8px">一 键 评 教</button>`
    ).on('click', async () => {
      try {
        const res = await fillAndMaybeSubmitAllTeachers(false, null);
        setStatus(`仅填充完成（${res.tabCount} 教师，未提交）`);
      } catch (e) {
        setStatus(String(e.message || e));
      }
    });
    const $fillSubmit = $(
      `<button type="button" class="ant-btn ant-btn-primary ${config.buttonClass}" style="margin-left:8px">评 教 并 提 交</button>`
    ).on('click', async () => {
      try {
        setGlobalStopped(false);
        const myToken = ++runToken;
        saveState({ stop: false });
        await runAnswerOnce(myToken);
      } catch (e) {
        setStatus(String(e.message || e));
      }
    });
    $parent.append($fill).append($fillSubmit);
  };

  const ensurePanel = () => {
    if (document.getElementById(PANEL_ID)) return;
    const st = loadState();
    const conc = getSavedConcurrency();
    const $panel = $(`
      <div id="${PANEL_ID}" style="position:fixed;right:16px;bottom:16px;z-index:999999;background:#111c;color:#fff;padding:12px 14px;border-radius:10px;font:13px/1.4 sans-serif;min-width:240px;max-width:320px;box-shadow:0 8px 24px #0006;backdrop-filter:blur(6px)">
        <div style="font-weight:700;margin-bottom:6px">UJS 评教 ${VERSION}</div>
        <div class="ujs-status" style="margin-bottom:8px;opacity:.92;word-break:break-word">${st.statusText || `待命 · 已评 ${getDoneCount()} 门 · 好评混搭`}</div>
        <label style="display:flex;align-items:center;gap:6px;margin-bottom:8px">并发
          <input class="ujs-conc" type="number" min="1" max="5" value="${conc}" style="width:48px;color:#111;border-radius:4px;border:0;padding:2px 4px"/>
          <span style="opacity:.7;font-size:12px">跨标签波次队列</span>
        </label>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="ujs-full" style="flex:1;padding:6px 8px;border:0;border-radius:6px;background:#1677ff;color:#fff;cursor:pointer">全自动</button>
          <button type="button" class="ujs-stop" style="padding:6px 8px;border:0;border-radius:6px;background:#555;color:#fff;cursor:pointer">停止</button>
          <button type="button" class="ujs-reset" style="padding:6px 8px;border:0;border-radius:6px;background:#333;color:#ddd;cursor:pointer">重置</button>
        </div>
        <div style="margin-top:8px;opacity:.7;font-size:12px">只选好评/次好评，不全满分 · URL 去重防重复计数</div>
      </div>
    `);
    $panel.find('.ujs-full').on('click', () => startFullAuto());
    $panel.find('.ujs-stop').on('click', () => stopFullAuto());
    $panel.find('.ujs-reset').on('click', () => resetQueueState());
    $panel.find('.ujs-conc').on('change', function () {
      this.value = setSavedConcurrency(this.value);
    });
    $('body').append($panel);
  };

  // --- Bootstrap & routing ---
  const mycosTest = async () => {
    if (/mycospxk\.com/i.test(location.hostname)) return true;
    if ($('a:contains("MyCOS"), [class*="MyCOS"]').length) return true;
    const $configJs = $('script').filter((_, el) => (($(el).attr('src') || '').includes('config.js')));
    if (!$configJs.length) return false;
    try {
      const text = await (await fetch($configJs.attr('src'))).text();
      return /mycos/i.test(text);
    } catch (e) {
      return false;
    }
  };

  const watchUrlChange = (onChange) => {
    const schedule = () => {
      if (routeTimer) clearTimeout(routeTimer);
      routeTimer = setTimeout(() => onChange(location.href), 300);
    };
    const wrap = (fn) =>
      function () {
        const ret = fn.apply(this, arguments);
        schedule();
        return ret;
      };
    history.pushState = wrap(history.pushState);
    history.replaceState = wrap(history.replaceState);
    window.addEventListener('popstate', schedule);
    window.addEventListener('hashchange', schedule);
  };

  const onRoute = async () => {
    dismissNoiseModals();
    ensurePanel();
    addAnswerButtons();

    // 采集链接期间或已有运行中的循环时，严禁重入！
    if (isCollecting || activeLoop) return;
    if (isGlobalStopped()) return;

    const autoParam = getHashQueryParam('ujs_auto');
    const runId = getHashQueryParam('ujs_run');
    if (autoParam === '1' && pageKind() === 'answer') {
      runWorkerOnce(runId);
      return;
    }

    const st = loadState();
    if (!st.running || st.stop) return;

    const myToken = ++runToken;
    if (pageKind() === 'answer') {
      runFullAutoAnswerLoop(myToken);
    } else if (pageKind() === 'details' && st.phase === 'after-batch') {
      saveState({ phase: '' });
      setStatus('本问卷批次结束，检查是否还有未完成…');
      const $toMain = $('a, button').filter((_, el) => /我的任务|任务列表/.test(($(el).text() || '')));
      if ($toMain.length) $toMain.first().trigger('click');
      else location.href = `${location.origin}${location.pathname}${location.search}#/my-task/main/UnFinished`;
    } else if (pageKind() === 'details') {
      runDetailsAuto(myToken);
    } else if (pageKind() === 'main') {
      runMainAuto(myToken);
    }
  };

  $(async () => {
    const ok = await mycosTest();
    if (!ok) return;
    log(`UJS Auto Review ${VERSION} / MyCOS 4.9.x`);
    ensurePanel();
    addAnswerButtons();

    const mo = new MutationObserver((mutations) => {
      // 忽略脚本自身面板的 DOM 变更，并做 150ms 防抖
      const onlyPanel = mutations.every((m) => {
        const panel = document.getElementById(PANEL_ID);
        return panel && (m.target === panel || panel.contains(m.target));
      });
      if (onlyPanel) return;
      if (observerTimer) return;
      observerTimer = setTimeout(() => {
        observerTimer = null;
        dismissNoiseModals();
        addAnswerButtons();
        ensurePanel();
      }, 150);
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });

    watchUrlChange(() => {
      onRoute();
    });
    onRoute();
  });
})(jQuery);
