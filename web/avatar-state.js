'use strict';

/* 流式对话 · avatar-state.js
   AI 头像的情绪状态：常量、瞬时状态时长与解析规则。
   纯函数便于单测；DOM 侧只消费 resolve() 的结果。
   状态切换按事件顺序驱动，不做优先级仲裁：
   例如 working 结束后回到 thinking 是合法的顺序变化。 */
(function () {
  var STATES = [
    'resting', 'aware', 'thinking', 'working', 'writing',
    'pleased', 'concerned', 'waiting', 'welcome',
  ];
  // 一次性状态：到点自动回 resting（毫秒）
  var TRANSIENT = { pleased: 1200, welcome: 1500 };

  /* 把“想切换到的状态”解析成最终状态：
     - 非法状态保持原样；
     - 用户在等（concerned）时，时间流逝不能把它改成 waiting；
     - 用户主动停止时不显示 pleased。 */
  function resolve(current, next, opts) {
    if (STATES.indexOf(next) < 0) return current;
    if (next === 'waiting' && current === 'concerned') return current;
    if (next === 'pleased' && opts && opts.stopped) return 'resting';
    return next;
  }

  function transientFor(state) {
    return TRANSIENT[state] || 0;
  }

  function isState(name) {
    return STATES.indexOf(name) >= 0;
  }

  if (typeof window !== 'undefined') {
    window.AvatarState = {
      STATES: STATES,
      TRANSIENT: TRANSIENT,
      resolve: resolve,
      transientFor: transientFor,
      isState: isState,
    };
  }
})();
