// 前端小修的回归：事件合并的追加快路径与去重排序语义不变；模态焦点循环只在跳出容器时接管。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ConversationEvent } from '../contracts/conversation.js';
import { mergeEvents } from '../web/conversation/project.js';
import { cycleModalFocus, wrappedFocusIndex } from '../web/ui/modalFocus.js';
import { safeHref } from '../web/conversation/markdown.js';

const event = (seq: number): ConversationEvent => ({ seq, type: 'message.delta', payload: { seq } });

test('mergeEvents：追加快路径下结果与逐条合并一致，已有事件保持有序且不改动入参', () => {
  const base = [event(1), event(2), event(3)];
  const merged = mergeEvents(base, [event(4), event(5)]);
  assert.deepEqual(merged.map(e => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(base.map(e => e.seq), [1, 2, 3], '入参不被改动');
  assert.equal(merged[0], base[0], '已有事件对象原样保留');
  // 逐条追加与一次合并等价
  let streamed: ConversationEvent[] = [];
  for (const e of [event(1), event(2), event(3), event(4), event(5)]) streamed = mergeEvents(streamed, [e]);
  assert.deepEqual(streamed.map(e => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(mergeEvents([event(5), event(4)], [event(6)]).map(e => e.seq), [4, 5, 6], '无序的已有事件不走快路径，仍被排序');
  assert.deepEqual(mergeEvents([], [event(2), event(1), event(1)]).map(e => e.seq), [1, 2], '来件重复按 seq 去重');
  assert.deepEqual(mergeEvents([event(3)], [event(1), event(3), event(4)]).map(e => e.seq), [1, 3, 4], '回放落后于高水位时补齐缺口且不覆盖已有事件');
});

test('modalFocus：焦点走到两端或落在容器外时绕回，中间位置交给浏览器默认顺序', () => {
  assert.equal(wrappedFocusIndex(0, 4, true), 3, 'Shift+Tab 在第一个元素上绕到最后一个');
  assert.equal(wrappedFocusIndex(-1, 4, true), 3, '焦点在容器外时 Shift+Tab 拉回最后一个');
  assert.equal(wrappedFocusIndex(2, 4, true), undefined);
  assert.equal(wrappedFocusIndex(3, 4, false), 0, 'Tab 在最后一个元素上绕到第一个');
  assert.equal(wrappedFocusIndex(-1, 4, false), 0, '焦点在容器外时 Tab 拉回第一个');
  assert.equal(wrappedFocusIndex(1, 4, false), undefined);
  assert.equal(wrappedFocusIndex(0, 1, false), 0, '只有一个可聚焦元素时 Tab 留在原地');
  assert.equal(wrappedFocusIndex(-1, 0, false), -1, '没有可聚焦元素时只阻止焦点离开');
});

test('modalFocus：cycleModalFocus 用最小假 DOM 验证——只在绕回时 preventDefault 并移动焦点，隐藏元素不参与', () => {
  const makeNode = (id: string, hidden = false) => ({
    id, focused: 0,
    closest: (selector: string) => (hidden && selector.includes('[hidden]') ? {} : null),
    focus() { this.focused += 1; },
  });
  const run = (ids: string[], activeId: string | null, shiftKey: boolean) => {
    const nodes = ids.map((id, index) => makeNode(id, index === 1));
    const container = { querySelectorAll: () => nodes };
    let prevented = 0;
    const active = nodes.find(node => node.id === activeId) ?? null;
    cycleModalFocus(container as unknown as HTMLElement, { shiftKey, preventDefault: () => { prevented += 1; } }, active as unknown as Element | null);
    return { prevented, focused: nodes.filter(node => node.focused > 0).map(node => node.id) };
  };
  assert.deepEqual(run(['a', 'hidden', 'b', 'c'], 'c', false), { prevented: 1, focused: ['a'] });
  assert.deepEqual(run(['a', 'hidden', 'b', 'c'], 'a', true), { prevented: 1, focused: ['c'] });
  assert.deepEqual(run(['a', 'hidden', 'b', 'c'], 'b', false), { prevented: 0, focused: [] }, '中间位置不接管');
  assert.deepEqual(run(['a', 'hidden', 'b', 'c'], null, false), { prevented: 1, focused: ['a'] }, '焦点在容器外时拉回');
  assert.deepEqual(run(['a', 'hidden'], 'a', true), { prevented: 1, focused: ['a'] });
});

test('外链协议白名单：研究记录与插件主页只接受 http(s)，javascript: 与 data: 不进入 href', () => {
  assert.equal(safeHref('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(safeHref('http://example.com'), 'http://example.com');
  for (const raw of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', 'file:///etc/passwd', '//evil.example/x', ' java\tscript:alert(1)']) {
    assert.equal(safeHref(raw), undefined, raw);
  }
});
