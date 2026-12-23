// ==UserScript==
// @name         Netflix 자동 건너뛰기 (Netflix Auto Skip)
// @namespace    https://github.com/jkeloper/skiip
// @version      1.2.1
// @description  넷플릭스와 티빙에서 오프닝 건너뛰기, 다음 에피소드를 자동으로 눌러줍니다. 넷플릭스에서는 줄거리 건너뛰기와 "아직 시청 중이신가요?" 계속하기도 누릅니다. Auto-clicks Skip Intro and Next Episode on netflix.com and tving.com, plus Skip Recap and the "Are you still watching?" Continue button on Netflix.
// @author       jkeloper
// @match        *://*.netflix.com/*
// @match        *://www.tving.com/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* 최상위 프레임에서만 실행 — 넷플릭스가 끼워넣는 iframe(플레이어/광고 등)에서
   * 타이머·옵저버·토스트가 중복 생성되는 것을 방지.
   * (@noframes 지시자가 무시되는 경우까지 대비한 런타임 가드.) */
  if (window.top !== window.self) return;

  /* =========================================================================
   * CONFIG — 기능별 on/off. 원하는 기능을 끄려면 해당 줄을 false 로 바꾸세요.
   * (Edit one line to disable any feature.)
   * ========================================================================= */
  const CONFIG = {
    skipIntro: true,      // 오프닝 건너뛰기 (Skip Intro)
    skipRecap: true,      // 줄거리 건너뛰기 (Skip Recap / Preplay) — 넷플릭스만
    nextEpisode: true,    // 다음 에피소드 자동 재생 (Next Episode seamless) — 티빙은 다음 시즌 포함
    stillWatching: true   // "아직 시청 중이신가요?" 계속하기 (Are you still watching? Continue) — 넷플릭스만
  };

  /* DEBUG=true 로 두면 콘솔에 매치된 후보 버튼을 출력합니다.
   * 사이트가 셀렉터를 바꿔서 동작이 멈추면 이 모드로 새 셀렉터(티빙은 새 문구)를 직접 찾을 수 있습니다.
   * (Logs matched candidates so you can rediscover changed selectors.) */
  const DEBUG = false;

  /* 동작 튜닝 값 (Timing knobs) */
  const COOLDOWN_MS = 2500;   // 동일 액션 재클릭 방지 쿨다운 (per-action cooldown)
  const INTERVAL_MS = 700;    // 안전망 폴링 주기 (safety-net polling)
  const DEBOUNCE_MS = 150;    // MutationObserver 디바운스
  const TOAST_MS    = 1800;   // 토스트 표시 시간

  const LS_ENABLED = 'nfAutoSkip.enabled'; // localStorage 키 (페이지 스토리지, 충돌 방지용 접두사)

  /* 전역 on/off (Alt+Shift+N 로 토글, localStorage 에 저장). */
  let masterEnabled = readEnabled();

  /* 액션별 마지막 클릭 시각 — 짧은 시간 내 연타를 막는다.
   * (요소 단위 영구 차단은 재사용되는 노드를 영원히 못 누르게 하므로 쓰지 않음.
   *  예외는 oncePerPage 액션 — 아래 firstSeen.) */
  const lastFiredAt = Object.create(null);

  /* oncePerPage 액션의 버튼이 이미 눌린 화면('액션 키 + 경로'). 시청자가 직접 누른 것도 센다. */
  const pressedPages = new Set();

  /* oncePerPage 액션의 버튼을 처음 본 화면과 시각.
   * 다음 화로 넘어갈 때는 주소가 먼저 바뀌고 재생 위치는 조금 뒤에 0 으로 돌아간다. 그 사이에는 이전 화의
   * 버튼이 남아 있거나 새 화의 버튼이 잠깐 그려질 수 있고, 그걸 누르면 한 화를 통째로 건너뛴다.
   * 그래서 처음 본 화면에서 SETTLE_MS 넘게 떠 있는 버튼만 누른다. */
  const firstSeen = new WeakMap();
  const SETTLE_MS = 1000; // 티빙에서 잰 그 사이는 12~14ms (2026-12-23, 6회). 느린 기기를 생각해 넉넉히 잡음.

  /* 요소 단위 재클릭 방지 — 액션 키 쿨다운만으로는 인트로/리캡이 같은 제네릭
   * 버튼(.watch-video--skip-content-button)을 서로 다른 액션 명의로 연속 클릭하는
   * 것을 막지 못한다. 최근 클릭한 노드를 짧은 TTL 동안 기억해 어느 액션에서든
   * 재클릭을 차단. (WeakMap 이라 노드가 사라지면 자동 GC — 영구 차단 아님.) */
  const elementFiredAt = new WeakMap();
  const ELEMENT_COOLDOWN_MS = 3000;

  /* =========================================================================
   * 진단 버퍼 — '다음 화로 넘어감'의 범인이 우리 스크립트인지 사이트 자체
   * 자동재생인지 한 줄로 판정하기 위한 항상-켜짐 로그. (DEBUG와 별개)
   * 클릭과 에피소드 전환만 기록하므로 노이즈가 거의 없음. SPA 전환에서도 유지됨.
   * 콘솔에서  window.__nfAutoSkip.dump()  로 확인.
   * ========================================================================= */
  const diag = [];
  function tstamp() {
    const d = new Date();
    return d.toLocaleTimeString('ko-KR', { hour12: false }) +
           '.' + String(d.getMilliseconds()).padStart(3, '0');
  }
  function record(kind, detail) {
    const entry = { t: tstamp(), kind: kind, detail: detail };
    diag.push(entry);
    if (diag.length > 200) diag.shift();
    console.log('[NF-AutoSkip]', entry.t, kind, '—', detail);
  }
  /** 요소를 식별 가능한 짧은 문자열로(data-uia/aria/텍스트). */
  function describeEl(el) {
    if (!el || !el.getAttribute) return String(el);
    const uia = el.getAttribute('data-uia');
    const aria = el.getAttribute('aria-label');
    const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return [uia && ('data-uia="' + uia + '"'),
            aria && ('aria-label="' + aria + '"'),
            txt && ('text="' + txt + '"')].filter(Boolean).join(' ');
  }

  /* =========================================================================
   * 액션 정의 — data-uia/CSS 셀렉터(로케일 독립, 1순위) + 한/영 텍스트 폴백.
   * 한국어 라벨은 넷플릭스 공식 표기 기준: "오프닝 건너뛰기" / "줄거리 건너뛰기".
   * ('인트로 건너뛰기', '요약 건너뛰기' 등은 잘못된 표기이므로 사용하지 않음.)
   * ========================================================================= */
  const NETFLIX_ACTIONS = [
    {
      key: 'skipIntro',
      label: '⏭ 오프닝 건너뛰기',
      selectors: [
        'button[data-uia="player-skip-intro"]',  // 최신·로케일 독립 (primary)
        '[aria-label="Skip Intro"]',              // 영문 DOM 폴백
        '.watch-video--skip-content > button',    // 클래스 기반 폴백
        '.watch-video--skip-content-button'       // 제네릭 'skip content'(인트로/리캡 공용)
      ],
      textKeywords: ['오프닝 건너뛰기', 'skip intro'],
      // 제네릭 'skip content' 셀렉터가 리캡 버튼까지 잡을 수 있으므로, recap/preplay
      // 로 식별되는 버튼은 명시적으로 제외한다. (skipRecap=false 인데도 이 액션이
      // 리캡 버튼을 눌러 개별 CONFIG 토글이 무력화되고 토스트가 오표기되는 것을 방지.)
      excludeSelectors: [
        '[data-uia="player-skip-recap"]',
        '[data-uia="player-skip-preplay"]'
      ]
    },
    {
      key: 'skipRecap',
      label: '⏭ 줄거리 건너뛰기',
      selectors: [
        'button[data-uia="player-skip-recap"]',   // primary
        'button[data-uia="player-skip-preplay"]', // 일부 레이아웃의 recap/preplay
        '[aria-label="Skip Recap"]',               // 영문 폴백
        '.watch-video--skip-preplay-button',       // 레거시 preplay 버튼
        '.watch-video--skip-content-button'        // 제네릭(인트로/리캡 공용)
      ],
      textKeywords: ['줄거리 건너뛰기', 'skip recap', 'skip summary'],
      // 위 제네릭 셀렉터가 인트로 버튼을 잡지 않도록 skip-intro 로 식별되는 버튼은 제외.
      excludeSelectors: ['[data-uia="player-skip-intro"]']
    },
    {
      key: 'nextEpisode',
      label: '⏭ 다음 에피소드 자동 클릭',
      /* 엔딩 크레딧에 뜨는 '심리스(seamless) 다음 에피소드' 오버레이만 자동 클릭한다.
       * 컨트롤 바에는 재생 내내 '다음 에피소드' 버튼이 상시 떠 있는데,
       * 그 버튼의 라벨(aria-label="Next Episode")이나 'next episode' 텍스트로 매칭하면
       * 크레딧 전(재생 도중)에도 곧장 다음 화로 넘어가 버린다.
       * 따라서 심리스 버튼의 data-uia(접두사 매치로 'draining' 카운트다운까지 포함)와
       * 카운트다운 전용 aria-label("Next episode in …")로만 한정한다. */
      selectors: [
        '[data-uia^="next-episode-seamless-button"]',
        '[aria-label^="Next episode in"]'
      ],
      // 텍스트 폴백 없음: '다음 에피소드'/'next episode' 라벨을 상시 컨트롤 버튼과
      // 심리스 오버레이가 공유하므로 텍스트로는 구분할 수 없다(오클릭 방지).
      textKeywords: [],
      // '크레딧 보기'(Watch Credits)는 다음 에피소드의 반대 동작이므로 절대 클릭 금지.
      excludeSelectors: ['[data-uia="watch-credits-seamless-button"]'],
      excludeTextKeywords: ['크레딧 보기', 'watch credits']
    },
    {
      key: 'stillWatching',
      label: '▶ 계속 시청하기 자동 클릭',
      selectors: [
        'button[data-uia="interrupt-autoplay-continue"]', // primary (로케일 독립, 신뢰원)
        '[aria-label^="Continue Playing"]',                // 영문 DOM 폴백
        '.interrupter-actions .nf-icon-button',            // 모달 액션 래퍼 내부
        '.interrupter-actions button'
      ],
      // 한국어 라벨은 1차 소스 미확인이라 좁은 문구만 폴백으로 둠(과매칭 방지).
      textKeywords: ['계속 시청하기']
    }
  ];

  /* 티빙 — 클래스 이름 끝의 해시(__ZtC6f 등)는 배포마다 바뀔 수 있어 앞부분만 본다.
   * (2026-12-23 웹 플레이어 기준. 줄거리 건너뛰기 버튼과 시청 확인 팝업은 없다.) */
  const TVING_ACTIONS = [
    {
      key: 'skipIntro',
      label: '⏭ 오프닝 건너뛰기',
      selectors: ['[class*="PcSkipOpeningButton_overlayButton"] button'],
      textKeywords: ['오프닝 건너뛰기']
    },
    {
      key: 'nextEpisode',
      label: '⏭ 다음 에피소드 자동 클릭',
      /* 엔딩 크레딧에 뜨는 카드만 누른다. 카드 안에는 재생 버튼과 닫기 버튼이 나란히 있다.
       * 컨트롤바의 다음 화 버튼(PcNextEpisodeButton_)은 재생 내내 떠 있으므로 넣지 않는다. */
      selectors: [
        '[class*="PcContinueNextEpisodeButton_episode"] > button:not([class*="btn__close"])',
        '[class*="PcNextSeasonButton_episode"] > button:not([class*="btn__close"])'
      ],
      textKeywords: ['다음 에피소드 재생', '다음 시즌 재생'],
      // 이동이 느리거나 이용권 안내가 뜨면 카드가 그대로 남는다. 같은 화에서 또 누르지 않는다.
      oncePerPage: true
    }
  ];

  /* 지금 열린 사이트. */
  const SITE = location.hostname === 'www.tving.com' ? {
    name: '티빙',
    watchPath: '/player/',
    autoplaySetting: '에피소드 목록의 "연속재생"',
    actions: TVING_ACTIONS,
    /* 티빙은 마우스가 멈추면(약 8초) 버튼을 DOM 에 둔 채 투명하게만 만든다.
     * 누를 때가 아닌 버튼은 DOM 에 아예 없으므로, 투명해도 누른다. */
    clickTransparent: true
  } : {
    name: '넷플릭스',
    watchPath: '/watch',
    autoplaySetting: '계정 설정',
    actions: NETFLIX_ACTIONS
  };

  /* =========================================================================
   * 유틸리티 (Utilities)
   * ========================================================================= */

  /** 현재 시청 화면인지 — 브라우즈/프로필 페이지의 'Continue' 류 오클릭 방지. */
  function onWatchPage() {
    return location.pathname.indexOf(SITE.watchPath) === 0;
  }

  function readEnabled() {
    try {
      const v = localStorage.getItem(LS_ENABLED);
      return v === null ? true : v === '1';
    } catch (e) {
      return true; // localStorage 접근 불가 시 기본 켜짐
    }
  }

  function writeEnabled(on) {
    try { localStorage.setItem(LS_ENABLED, on ? '1' : '0'); } catch (e) { /* 무시 */ }
  }

  /**
   * 요소가 실제로 보이는지 검사.
   * 0 크기 거부 + 조상까지 포함한 가시성/투명도 검사(checkVisibility).
   * (투명한 버튼도 누르는 사이트에서는 투명도를 검사하지 않는다 — SITE.clickTransparent)
   */
  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;

    // checkVisibility 는 조상의 opacity:0 / visibility:hidden / display:none 까지 반영.
    if (typeof el.checkVisibility === 'function') {
      try {
        return el.checkVisibility({
          opacityProperty: !SITE.clickTransparent,
          visibilityProperty: true,
          contentVisibilityAuto: true
        });
      } catch (e) { /* 폴백으로 진행 */ }
    }

    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    if (el.offsetParent === null && style.position !== 'fixed') return false;
    return true;
  }

  /** 요소의 textContent + aria-label + title 을 소문자로 정규화. */
  function elementText(el) {
    const aria = el.getAttribute ? (el.getAttribute('aria-label') || '') : '';
    const title = el.getAttribute ? (el.getAttribute('title') || '') : '';
    return ((el.textContent || '') + ' ' + aria + ' ' + title)
      .replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function clickableCandidates() {
    return Array.prototype.slice.call(
      document.querySelectorAll('button, a, [role="button"]')
    );
  }

  function matchesAnyKeyword(text, keywords) {
    if (!keywords) return false;
    for (let i = 0; i < keywords.length; i++) {
      if (text.indexOf(keywords[i].toLowerCase()) !== -1) return true;
    }
    return false;
  }

  function isExcluded(el, action, text) {
    if (action.excludeSelectors) {
      for (const sel of action.excludeSelectors) {
        try { if (el.matches(sel) || el.closest(sel)) return true; } catch (e) { /* 무시 */ }
      }
    }
    if (action.excludeTextKeywords && matchesAnyKeyword(text, action.excludeTextKeywords)) {
      return true;
    }
    return false;
  }

  function offCooldown(key) {
    return (Date.now() - (lastFiredAt[key] || 0)) >= COOLDOWN_MS;
  }

  /** 지금 화면에 자리 잡은 버튼인지 — 처음 본 화면 그대로이고 SETTLE_MS 넘게 떠 있었는지. */
  function settledHere(el, page) {
    if (!firstSeen.has(el)) firstSeen.set(el, { page: page, at: Date.now() });
    const seen = firstSeen.get(el);
    return seen.page === page && (Date.now() - seen.at) >= SETTLE_MS;
  }

  /**
   * 클릭. 두 사이트 모두 실제 <button> 이라 native click() 으로 React 핸들러가 발화함.
   * 중복 발화(이중 클릭)를 막기 위해 합성 이벤트를 추가로 쏘지 않음.
   */
  function safeClick(el) {
    try {
      el.click();
      return true;
    } catch (e) {
      if (DEBUG) console.warn('[NF-AutoSkip] click() 실패:', e);
      return false;
    }
  }

  /* =========================================================================
   * 토스트 UI (Non-intrusive toast) — 전체화면에서도 보이도록 부모를 옮겨줌.
   * ========================================================================= */
  let toastEl = null;
  let toastTimer = null;

  function injectStyleOnce() {
    if (document.getElementById('nf-autoskip-style')) return;
    const style = document.createElement('style');
    style.id = 'nf-autoskip-style';
    style.textContent = [
      '#nf-autoskip-toast{',
      '  position:fixed; right:24px; bottom:90px; z-index:2147483647;',
      '  background:rgba(20,20,20,.92); color:#fff;',
      '  font-family:-apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif;',
      '  font-size:14px; line-height:1.4; padding:10px 16px; border-radius:8px;',
      '  box-shadow:0 4px 18px rgba(0,0,0,.45); pointer-events:none;',
      '  opacity:0; transform:translateY(8px);',
      '  transition:opacity .18s ease, transform .18s ease;',
      '  max-width:60vw; white-space:nowrap;',
      '}',
      '#nf-autoskip-toast.nf-show{ opacity:1; transform:translateY(0); }'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function showToast(message) {
    injectStyleOnce();
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.id = 'nf-autoskip-toast';
    }
    // 전체화면일 때는 fullscreen 요소 안에 넣어야 화면에 보임.
    const parent = document.fullscreenElement || document.body || document.documentElement;
    if (toastEl.parentNode !== parent) parent.appendChild(toastEl);

    toastEl.textContent = message;
    void toastEl.offsetWidth; // 리플로우 강제 (transition 보장)
    toastEl.classList.add('nf-show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      if (toastEl) toastEl.classList.remove('nf-show');
    }, TOAST_MS);
  }

  /* =========================================================================
   * 한 액션의 타깃 요소 찾기 — 셀렉터 우선, 없으면 텍스트 폴백.
   * 보이지 않거나, 제외 대상이거나, 이번 스캔에서 이미 누른 요소는 반환하지 않음.
   * ========================================================================= */
  function findTarget(action, firedThisPass) {
    // 1) 셀렉터 우선 (data-uia/CSS)
    for (const sel of action.selectors) {
      let list;
      try { list = document.querySelectorAll(sel); } catch (e) { continue; }
      for (const el of list) {
        if (firedThisPass.has(el)) continue;
        if (!isVisible(el)) continue;
        const text = elementText(el);
        if (isExcluded(el, action, text)) continue;
        if (DEBUG) console.log('[NF-AutoSkip] 셀렉터 매치:', action.key, sel, el);
        return el;
      }
    }
    // 2) 텍스트 키워드 폴백 (한/영)
    const candidates = clickableCandidates();
    for (const el of candidates) {
      if (firedThisPass.has(el)) continue;
      if (!isVisible(el)) continue;
      const text = elementText(el);
      if (!text) continue;
      if (isExcluded(el, action, text)) continue;
      if (matchesAnyKeyword(text, action.textKeywords)) {
        if (DEBUG) console.log('[NF-AutoSkip] 텍스트 폴백 매치:', action.key, '"' + text + '"', el);
        return el;
      }
    }
    return null;
  }

  /* =========================================================================
   * DEBUG 진단 — 셀렉터가 깨져 아무것도 매치되지 않는 상황에서도 사용자가
   * 새 셀렉터를 찾을 수 있도록, 시청 화면의 '보이는' 클릭 후보를 콘솔에 덤프.
   * 후보 구성이 바뀔 때만 출력해 스팸을 막는다. (기존 DEBUG 로그는 '매치 성공'
   * 시에만 찍혀, 정작 셀렉터가 깨진 순간엔 아무 로그도 안 나오던 문제를 보완.)
   * ========================================================================= */
  let lastDebugSig = '';
  function debugDumpCandidates() {
    if (!onWatchPage()) return;
    const visible = clickableCandidates().filter(isVisible);
    const sig = visible.map(describeEl).join(' | ');
    if (sig === lastDebugSig) return; // 구성이 그대로면 재출력하지 않음
    lastDebugSig = sig;
    if (!visible.length) return;
    console.log('[NF-AutoSkip][DEBUG] 시청 화면의 보이는 클릭 후보 ' +
      visible.length + '개 — 새 셀렉터 조사용 (data-uia / aria-label / text):');
    visible.forEach(function (el) { console.log('  •', describeEl(el), el); });
  }

  /* =========================================================================
   * 스캔 — 활성 액션을 한 번씩 검사하고 필요 시 1회 클릭.
   * (옵저버와 인터벌이 모두 이 함수를 호출.)
   * ========================================================================= */
  function scan() {
    if (DEBUG) debugDumpCandidates(); // 매치 실패 시에도 후보를 볼 수 있게(셀렉터 조사용)
    if (!masterEnabled) return;
    if (!onWatchPage()) return; // 시청 화면 밖에서는 아무것도 누르지 않음

    // 같은 스캔 패스에서 한 요소가 두 액션에 의해 중복 클릭되는 것을 방지.
    const firedThisPass = new Set();

    for (const action of SITE.actions) {
      if (!CONFIG[action.key]) continue;

      let target = null;
      try { target = findTarget(action, firedThisPass); }
      catch (e) { if (DEBUG) console.warn('[NF-AutoSkip] findTarget 오류:', action.key, e); continue; }
      if (!target) continue;

      // settledHere 를 가장 먼저 부른다: 지금 누르지 않을 버튼도 '처음 본 화면'을 남겨야 주소가 바뀐 뒤 막힌다.
      const page = action.key + location.pathname;
      if (action.oncePerPage && (!settledHere(target, page) || pressedPages.has(page))) continue;
      if (!offCooldown(action.key)) continue;

      // 다른 액션이 방금 누른 바로 그 노드면(예: 페이드아웃 중 잔존한 스킵 버튼)
      // 재클릭하지 않는다. 액션 키 쿨다운과 별개인 요소 단위 가드.
      const elPrev = elementFiredAt.get(target);
      if (elPrev && (Date.now() - elPrev) < ELEMENT_COOLDOWN_MS) continue;

      lastFiredAt[action.key] = Date.now();
      elementFiredAt.set(target, Date.now());
      firedThisPass.add(target);

      if (safeClick(target)) {
        showToast(action.label);
        record('CLICK', action.key + '  →  ' + describeEl(target));
        if (DEBUG) console.log('[NF-AutoSkip] 클릭 요소:', action.key, target);
      }
    }
  }

  /* =========================================================================
   * 감지: MutationObserver(디바운스) + setInterval 안전망.
   * 둘 다 같은 scan() 을 호출하며 SPA 화면 전환에도 계속 동작.
   * ========================================================================= */
  let debounceTimer = null;
  function scheduleScan() {
    if (debounceTimer) return;
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      scan();
    }, DEBOUNCE_MS);
  }

  const observer = new MutationObserver(scheduleScan);
  function startObserving() {
    try {
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        // 'class' 는 재생 중 매 프레임 바뀌어 옵저버가 과하게 발화하므로 제외.
        attributeFilter: ['data-uia', 'aria-label']
      });
    } catch (e) {
      if (DEBUG) console.warn('[NF-AutoSkip] observer 시작 실패:', e);
    }
  }

  // 인트로/리캡 버튼은 ~7초만 보이므로 짧은 주기 폴링으로 보강. SPA 전환도 커버.
  setInterval(scan, INTERVAL_MS);
  // 뒤로/앞으로 내비게이션 시 즉시 한 번 더.
  window.addEventListener('popstate', scheduleScan);

  /* oncePerPage 버튼이 눌린 화면을 기록한다. SETTLE_MS 를 기다리는 사이 시청자가 먼저 누를 수 있으므로,
   * 누가 눌렀든 클릭 이벤트로 센다. */
  document.addEventListener('click', function (e) {
    for (let el = e.target; el; el = el.parentElement) {
      if (firstSeen.has(el)) pressedPages.add(firstSeen.get(el).page);
    }
  }, true);

  /* =========================================================================
   * 진단: 에피소드 전환 감지 → '원인' 자동 판정.
   * 시청 화면의 경로가 바뀌면 = 다음 화로 넘어간 것. 그 직전에 우리가
   * nextEpisode 를 클릭했는지로 범인을 가린다.
   *   - 직전 4초 내 우리 클릭 있음  → 우리 스크립트 탓
   *   - 없음                        → 사이트 자체 자동재생(또는 사용자)
   * ========================================================================= */
  let lastPath = location.pathname;
  function checkEpisodeChange() {
    const cur = location.pathname;
    if (cur === lastPath) return;
    const sinceNext = Date.now() - (lastFiredAt.nextEpisode || 0);
    const cause = sinceNext < 4000
      ? '⚠️ 우리 스크립트 (nextEpisode 클릭 ' + sinceNext + 'ms 전)'
      : '✅ 우리 아님 — ' + SITE.name + ' 자체 자동재생 또는 사용자 조작';
    record('EPISODE-CHANGE', lastPath + ' → ' + cur + '   원인: ' + cause);
    lastPath = cur;
  }
  setInterval(checkEpisodeChange, 500);
  window.addEventListener('popstate', checkEpisodeChange);

  /* 콘솔에서 사후 확인용. (예: window.__nfAutoSkip.dump()) */
  window.__nfAutoSkip = {
    version: '1.2.1',
    get enabled() { return masterEnabled; },
    config: CONFIG,
    log: diag,
    dump: function () {
      try { console.table(diag); } catch (e) { console.log(diag); }
      return diag;
    }
  };

  /* =========================================================================
   * 키보드 토글 (Alt+Shift+N) — 마스터 on/off, localStorage 영속.
   * macOS 에서 Alt 조합은 e.key 가 불안정하므로 e.code 로만 판정.
   * ========================================================================= */
  function onKeyDown(e) {
    // 키를 누르고 있을 때의 자동 반복(keydown 연발)로 마스터가 초당 수차례
    // 뒤집히는 것을 방지 — 물리적 첫 입력만 처리.
    if (e.repeat) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (e.altKey && e.shiftKey && e.code === 'KeyN') {
      e.preventDefault();
      masterEnabled = !masterEnabled;
      writeEnabled(masterEnabled);
      showToast(masterEnabled ? '✅ 자동 건너뛰기 ON' : '⛔ 자동 건너뛰기 OFF');
      if (DEBUG) console.log('[NF-AutoSkip] 마스터 토글:', masterEnabled);
    }
  }
  window.addEventListener('keydown', onKeyDown, true);

  /* =========================================================================
   * 부트스트랩 (Bootstrap)
   * ========================================================================= */
  startObserving();
  scan(); // 초기 1회 스캔
  // 진단 안내는 항상 출력(DEBUG 무관) — '다음 화 넘어감' 원인 추적용.
  console.log('%c[NF-AutoSkip] v1.2.1 로드됨.', 'font-weight:bold',
    '\n  다음 화로 넘어간 뒤 콘솔에서  window.__nfAutoSkip.dump()  실행 →' +
    '\n  EPISODE-CHANGE 행의 "원인"을 보세요.' +
    '\n  · "⚠️ 우리 스크립트" = 이 스크립트가 누른 것 (크레딧에서 넘어갔다면 정상, 재생 도중이면 잘못 누른 것)' +
    '\n  · "✅ 우리 아님"     = ' + SITE.name + ' 자체 자동재생 (' + SITE.autoplaySetting + '에서 끄세요)');
  if (DEBUG) console.log('[NF-AutoSkip] 마스터:', masterEnabled, 'CONFIG:', CONFIG);
})();
