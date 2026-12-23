import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, webkit } from 'playwright';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const SCRIPT = read('../netflix-auto-skip.user.js');
const FIXTURES = { 'www.tving.com': read('./fixtures/tving.html'), 'www.netflix.com': read('./fixtures/netflix.html') };

/** 유저스크립트 매니저처럼 @match 에 맞는 주소에서만 스크립트를 넣는다. */
const MATCHES = [...SCRIPT.matchAll(/^\/\/ @match\s+(\S+)$/gm)].map(([, pattern]) => {
  const [, scheme, host, path] = pattern.match(/^(\*|https?):\/\/([^/]+)(\/.*)$/);
  const escape = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${scheme === '*' ? 'https?' : scheme}://${host.startsWith('*.') ? '([^/]+\\.)?' + escape(host.slice(2)) : escape(host)}${escape(path)}$`);
});

// 사파리(WebKit)가 실제 사용 환경이고, Chromium 은 Tampermonkey 로 쓰는 경우다.
for (const engine of [webkit, chromium]) {
  describe(engine.name(), () => {
    let browser;
    before(async () => { browser = await engine.launch(); });
    after(() => browser.close());

    /** 실제 사이트에 접속하지 않고, 그 주소에 모형 페이지를 띄운다. 시간은 가짜 시계로 돌린다. */
    async function open(t, url) {
      const context = await browser.newContext();
      t.after(() => context.close());
      await context.route('**/*', (route) => route.fulfill({
        contentType: 'text/html; charset=utf-8', body: FIXTURES[new URL(route.request().url()).hostname]
      }));
      const page = await context.newPage();
      await page.clock.install();
      await page.clock.pauseAt(Date.now() + 60_000); // 안 멈추면 컴퓨터가 바쁠 때 실제 시간이 섞인다
      await page.goto(url);
      if (MATCHES.some((re) => re.test(url))) await page.addScriptTag({ content: SCRIPT });
      return {
        page,
        sim: (fn, arg) => page.evaluate(fn, arg),
        pass: (seconds) => page.clock.runFor(seconds * 1000),
        clicks: () => page.evaluate(() => sim.clicks),
        path: () => page.evaluate(() => location.pathname),
        toast: () => page.evaluate(() => document.getElementById('nf-autoskip-toast')?.textContent ?? null)
      };
    }

    describe('티빙', () => {
      const player = (code) => `https://www.tving.com/player/${code}`;

      test('오프닝이 시작되면 건너뛴다', async (t) => {
        const tv = await open(t, player('E1'));
        await tv.sim(() => sim.play(1));
        await tv.pass(5);
        assert.deepEqual(await tv.clicks(), ['skip-opening']);
        assert.equal(await tv.sim(() => sim.time), 90);
        assert.equal(await tv.toast(), '⏭ 오프닝 건너뛰기');
      });

      test('마우스를 안 움직여 버튼이 투명해져도 오프닝을 건너뛴다', async (t) => {
        const tv = await open(t, player('E2'));
        await tv.sim(() => sim.play(60, { idle: true }));
        await tv.pass(5);
        assert.deepEqual(await tv.clicks(), []);
        await tv.sim(() => sim.play(121, { idle: true }));
        await tv.pass(5);
        assert.deepEqual(await tv.clicks(), ['skip-opening']);
      });

      test('되감아 오프닝으로 돌아와도, 이어서 본 다음 화에서도 오프닝을 건너뛴다', async (t) => {
        const tv = await open(t, player('E1'));
        for (const time of [1, 1, 3401, 121]) {
          await tv.sim((at) => sim.play(at), time);
          await tv.pass(5);
        }
        assert.deepEqual(await tv.clicks(), ['skip-opening', 'skip-opening', 'next@E1', 'skip-opening']);
      });

      test('마우스를 안 움직여도 크레딧마다 다음 화로, 마지막 화에서는 다음 시즌으로 넘어간다', async (t) => {
        const tv = await open(t, player('E1'));
        for (const next of ['/player/E2', '/player/E3', '/player/E101']) {
          await tv.sim(() => sim.play(3401, { idle: true }));
          await tv.pass(5);
          assert.equal(await tv.path(), next);
        }
        assert.deepEqual(await tv.clicks(), ['next@E1', 'next@E2', 'nextSeason@E3']);
      });

      test('이동이 느리거나, 주소가 먼저 바뀌고 이전 버튼이 남아 있어도 다음 화를 한 번만 누른다', async (t) => {
        const tv = await open(t, player('E1'));
        await tv.sim(() => { sim.navigationMs = 20_000; sim.settleMs = 5_000; sim.play(3401); });
        await tv.pass(15);
        assert.deepEqual(await tv.clicks(), ['next@E1']);
        await tv.pass(45);
        assert.deepEqual(await tv.clicks(), ['next@E1']);
        assert.equal(await tv.path(), '/player/E2');
      });

      test('앞 화로 돌아갔다가 직접 다음 화로 넘어가도, 남아 있는 이전 버튼을 눌러 한 화를 건너뛰지 않는다', async (t) => {
        for (const stay of [10, 0.3]) { // 0.3초면 스크립트가 방금 누른 뒤의 쿨다운이 아직 안 끝났다
          const tv = await open(t, player('E1'));
          await tv.sim(() => sim.play(3401));
          await tv.pass(2);
          await tv.sim(() => sim.go('/player/E1'));
          await tv.pass(0.1);
          await tv.sim(() => { sim.settleMs = 5_000; sim.play(3401); });
          await tv.pass(stay);
          assert.equal(await tv.path(), '/player/E1');
          await tv.sim(() => sim.go('/player/E2'));
          await tv.pass(10);
          assert.equal(await tv.path(), '/player/E2');
          await tv.sim(() => { sim.settleMs = 0; sim.play(3401); });
          await tv.pass(10);
          assert.deepEqual(await tv.clicks(), ['next@E1', 'next@E2']);
        }
      });

      test('시즌 마지막 화로 넘어가는 순간 잠깐 그려진 다음 시즌 버튼은 누르지 않는다', async (t) => {
        const tv = await open(t, player('E2'));
        await tv.sim(() => { sim.navigationMs = 3_000; sim.settleMs = 500; sim.play(3401, { idle: true }); });
        await tv.pass(15);
        assert.deepEqual(await tv.clicks(), ['next@E2']);
        assert.equal(await tv.path(), '/player/E3');
      });

      test('이미 넘어간 화로 뒤로 가기를 거듭하면, 크레딧에서 이어 보더라도 다시 누르지 않는다', async (t) => {
        const tv = await open(t, player('E1'));
        for (let i = 0; i < 2; i++) { await tv.sim(() => sim.play(3401)); await tv.pass(5); }
        assert.equal(await tv.path(), '/player/E3');
        for (const previous of ['/player/E2', '/player/E1']) {
          await tv.sim(() => new Promise((moved) => {
            sim.settleMs = 2_000;
            window.addEventListener('popstate', moved, { once: true });
            history.back();
          }));
          await tv.pass(3);
          await tv.sim(() => sim.play(3401));
          await tv.pass(10);
          assert.equal(await tv.path(), previous);
        }
        assert.deepEqual(await tv.clicks(), ['next@E1', 'next@E2']);
      });

      test('다음 시즌에 구매가 필요해 넘어가지 못하면, 되감았다가 크레딧으로 돌아와도 다시 누르지 않는다', async (t) => {
        const tv = await open(t, player('E9'));
        for (const time of [3401, 1000, 3401]) {
          await tv.sim((at) => sim.play(at), time);
          await tv.pass(30);
        }
        assert.deepEqual(await tv.clicks(), ['nextSeason@E9']);
      });

      test('시청자가 다음 시즌 버튼을 먼저 누르면 스크립트가 한 번 더 누르지 않는다', async (t) => {
        const tv = await open(t, player('E9'));
        await tv.sim(() => sim.play(3401));
        await tv.pass(0.9);
        await tv.page.locator('[data-name=go] p').first().click({ force: true });
        await tv.pass(30);
        assert.deepEqual(await tv.clicks(), ['nextSeason@E9']);
      });

      test('다음 화로 넘어간 것이 이 스크립트 때문인지 콘솔 기록에 남긴다', async (t) => {
        const tv = await open(t, player('E1'));
        await tv.sim(() => sim.play(3401));
        await tv.pass(7);
        await tv.sim(() => sim.go('/player/E3'));
        await tv.pass(5);
        const changes = await tv.sim(() => __nfAutoSkip.log.filter((e) => e.kind === 'EPISODE-CHANGE').map((e) => e.detail));
        assert.deepEqual(changes.map((detail) => detail.includes('우리 스크립트')), [true, false]);
      });

      test('재생 중에는 컨트롤바의 다음 화 버튼과 광고 건너뛰기 버튼을 누르지 않는다', async (t) => {
        const tv = await open(t, player('E1'));
        await tv.sim(() => sim.play(1000));
        await tv.pass(60);
        assert.deepEqual(await tv.clicks(), []);
      });

      test('새로고침 없이 재생 화면에 들어가면 동작하고, 재생 화면 밖에서는 들어가기 전에도 나온 뒤에도 누르지 않는다', async (t) => {
        const tv = await open(t, 'https://www.tving.com/contents/P1?from=/player/E1');
        await tv.pass(10);
        assert.deepEqual(await tv.clicks(), []);
        await tv.sim(() => sim.go('/player/E1'));
        await tv.pass(1);
        await tv.sim(() => sim.play(1));
        await tv.pass(5);
        assert.deepEqual(await tv.clicks(), ['skip-opening']);
        await tv.sim(() => sim.go('/contents/P1'));
        await tv.pass(10);
        assert.deepEqual(await tv.clicks(), ['skip-opening']);
      });

      test('⌥⇧N 으로 끄면 누르지 않고, 다시 켜면 누른다', async (t) => {
        const tv = await open(t, player('E1'));
        await tv.page.keyboard.press('Alt+Shift+KeyN');
        await tv.sim(() => sim.play(1));
        await tv.pass(10);
        assert.deepEqual(await tv.clicks(), []);
        await tv.page.keyboard.press('Alt+Shift+KeyN');
        await tv.pass(5);
        assert.deepEqual(await tv.clicks(), ['skip-opening']);
      });

      test('티빙이 클래스 이름, 문구, 카드 안의 버튼 순서 중 하나를 바꿔도 동작한다', async (t) => {
        for (const change of [
          () => { for (const k in sim.overlays) sim.overlays[k] = sim.overlays[k].replaceAll(/Pc\w+Button_/g, 'Renamed_'); },
          () => { for (const k in sim.overlays) sim.overlays[k] = sim.overlays[k].replaceAll(/오프닝 건너뛰기|다음 에피소드 재생|다음 시즌 재생/g, '바뀐 문구'); },
          () => { for (const k in sim.overlays) sim.overlays[k] = sim.overlays[k].replace(/(<button.*?<\/button>)\s*(<button.*?<\/button>)/s, '$2$1'); }
        ]) {
          const tv = await open(t, player('E1'));
          await tv.sim(change);
          await tv.sim(() => sim.play(1));
          await tv.pass(5);
          for (let i = 0; i < 3; i++) { await tv.sim(() => sim.play(3401)); await tv.pass(5); }
          assert.deepEqual(await tv.clicks(), ['skip-opening', 'next@E1', 'next@E2', 'nextSeason@E3']);
        }
      });
    });

    describe('넷플릭스(기존 동작 유지)', () => {
      const watch = 'https://www.netflix.com/watch/1';
      const intro = '<button data-uia="player-skip-intro" class="watch-video--skip-content-button" data-name="b">오프닝 건너뛰기</button>';
      /** 화면을 차례로 띄우고 각각 seconds 초 뒤까지 본다. */
      const shows = async (t, screens, seconds = 5) => {
        const nf = await open(t, watch);
        for (const html of screens) {
          await nf.sim((h) => sim.show(h), html);
          await nf.pass(seconds);
        }
        return { clicks: await nf.clicks(), toast: await nf.toast() };
      };

      test('오프닝, 줄거리, 다음 에피소드, 시청 확인 버튼을 뜰 때마다 한 번씩 누른다', async (t) => {
        for (const [html, toast] of [
          ['<button data-uia="player-skip-intro" data-name="b">오프닝 건너뛰기</button>', '⏭ 오프닝 건너뛰기'],
          ['<button data-uia="player-skip-recap" class="watch-video--skip-content-button" data-name="b">줄거리 건너뛰기</button>', '⏭ 줄거리 건너뛰기'],
          ['<button data-uia="next-episode-seamless-button-draining" data-name="b">다음 에피소드</button>', '⏭ 다음 에피소드 자동 클릭'],
          ['<div class="interrupter-actions"><button data-uia="interrupt-autoplay-continue" data-name="b">계속 시청하기</button></div>', '▶ 계속 시청하기 자동 클릭']
        ]) assert.deepEqual(await shows(t, [html, html]), { clicks: ['b', 'b'], toast });
      });

      test('문구가 달라도 data-uia 만으로 누른다', async (t) => {
        for (const [uia, toast] of [
          ['player-skip-intro', '⏭ 오프닝 건너뛰기'],
          ['player-skip-recap', '⏭ 줄거리 건너뛰기'],
          ['player-skip-preplay', '⏭ 줄거리 건너뛰기'],
          ['next-episode-seamless-button', '⏭ 다음 에피소드 자동 클릭'],
          ['interrupt-autoplay-continue', '▶ 계속 시청하기 자동 클릭']
        ]) assert.deepEqual(await shows(t, [`<button data-uia="${uia}" data-name="b">…</button>`]), { clicks: ['b'], toast });
      });

      test('data-uia 가 바뀌어도 문구나 aria-label 로 누르고, 앞에 숨은 버튼이 있어도 보이는 버튼을 누른다', async (t) => {
        for (const [html, toast] of [
          ['<button data-name="b">오프닝 건너뛰기</button>', '⏭ 오프닝 건너뛰기'],
          ['<button aria-label="Next episode in 5 seconds" data-name="b">▶</button>', '⏭ 다음 에피소드 자동 클릭'],
          ['<button data-uia="next-episode-seamless-button" hidden></button><button data-uia="next-episode-seamless-button-draining" data-name="b">▶</button>', '⏭ 다음 에피소드 자동 클릭']
        ]) assert.deepEqual(await shows(t, [html]), { clicks: ['b'], toast });
      });

      test('컨트롤바의 다음 에피소드, 크레딧 보기, 광고 건너뛰기, 안 보이는 버튼은 누르지 않는다', async (t) => {
        for (const html of [
          '',
          '<button data-uia="control-next" aria-label="Next Episode" data-name="b"></button>',
          '<button data-uia="watch-credits-seamless-button" data-name="b">크레딧 보기</button>',
          '<button data-name="b">광고 건너뛰기</button>',
          '<button data-uia="player-skip-intro" style="width:0;height:0;padding:0;border:0" data-name="b"></button>',
          '<div style="opacity:0"><button data-uia="player-skip-intro" data-name="b">오프닝 건너뛰기</button></div>',
          '<div style="visibility:hidden"><button data-uia="player-skip-intro" data-name="b">오프닝 건너뛰기</button></div>'
        ]) assert.deepEqual(await shows(t, [html], 10), { clicks: [], toast: null });
      });

      test('시청 화면 밖에서는 누르지 않고, 새로고침 없이 시청 화면에 들어가면 동작한다', async (t) => {
        const nf = await open(t, 'https://www.netflix.com/browse');
        await nf.sim((h) => sim.show(h), intro);
        await nf.pass(10);
        assert.deepEqual(await nf.clicks(), []);
        await nf.sim(() => history.pushState({}, '', '/watch/1'));
        await nf.pass(5);
        assert.deepEqual(await nf.clicks(), ['b']);
      });

      test('버튼이 잠시 남아 있거나 곧바로 다시 그려져도 연달아 누르지 않는다', async (t) => {
        const generic = '<button class="watch-video--skip-content-button" data-name="b" data-sticky>건너뛰기</button>';
        assert.deepEqual(await shows(t, [generic], 1), { clicks: ['b'], toast: '⏭ 오프닝 건너뛰기' });
        const next = '<button data-uia="next-episode-seamless-button" data-name="b">다음 에피소드</button>';
        assert.deepEqual((await shows(t, [next, next], 0.5)).clicks, ['b']);
        const sticky = '<button data-uia="player-skip-intro" data-name="a" data-sticky>오프닝 건너뛰기</button>';
        assert.deepEqual((await shows(t, [sticky, sticky + next], 1)).clicks, ['a', 'b']); // 다른 동작은 기다리지 않는다
      });

      test('눌러도 남아 있는 다음 에피소드 버튼은 쿨다운 뒤 다시 누른다', async (t) => {
        const html = '<button data-uia="next-episode-seamless-button" data-name="b" data-sticky>다음 에피소드</button>';
        assert.deepEqual((await shows(t, [html], 8)).clicks, ['b', 'b', 'b']);
      });

      test('⌥⇧N 으로 켜고 끈 설정은 새로고침해도 유지된다', async (t) => {
        const nf = await open(t, watch);
        const reload = async () => {
          await nf.page.reload();
          await nf.page.addScriptTag({ content: SCRIPT });
          await nf.sim((h) => sim.show(h), intro);
          await nf.pass(5);
          return nf.clicks();
        };
        // 맥에서는 ⌥ 때문에 글자가 '˜' 로 들어오고, 누르고 있으면 같은 키가 반복된다.
        const toggle = () => nf.sim(() => {
          for (const repeat of [false, true]) {
            window.dispatchEvent(new KeyboardEvent('keydown', { key: '˜', code: 'KeyN', altKey: true, shiftKey: true, repeat }));
          }
        });
        await nf.sim(() => localStorage.setItem('nfAutoSkip.enabled', '0')); // 이전 버전에서 꺼 둔 상태
        assert.deepEqual(await reload(), []);
        await toggle();
        assert.deepEqual(await reload(), ['b']);
        await toggle();
        assert.deepEqual(await reload(), []);
      });

      test('CONFIG 에서 끈 동작은 누르지 않는다', async (t) => {
        const nf = await open(t, watch);
        await nf.sim(() => { __nfAutoSkip.config.skipIntro = false; });
        await nf.sim((h) => sim.show(h), intro);
        await nf.pass(5);
        assert.deepEqual(await nf.clicks(), []);
      });
    });
  });
}
