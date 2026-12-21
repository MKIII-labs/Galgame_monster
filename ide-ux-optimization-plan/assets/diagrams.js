/* IDE 体验优化方案 · Mermaid 初始化（主题变量取自页面 CSS 变量） */
(function () {
  if (!window.mermaid) return;
  var css = function (name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  };
  var ink = css('--ink');
  var accent = css('--accent');
  var accent2 = css('--accent2');
  var bg2 = css('--bg2');
  var muted = css('--muted');
  var fontFamily = getComputedStyle(document.body).fontFamily;
  window.mermaid.initialize({
    startOnLoad: true,
    securityLevel: 'loose',
    theme: 'base',
    fontFamily: fontFamily,
    themeVariables: {
      fontFamily: fontFamily,
      fontSize: '13px',
      primaryColor: css('--accent-soft'),
      primaryTextColor: ink,
      primaryBorderColor: accent,
      secondaryColor: css('--accent2-soft'),
      secondaryTextColor: ink,
      secondaryBorderColor: accent2,
      tertiaryColor: bg2,
      tertiaryTextColor: muted,
      lineColor: muted,
      textColor: ink,
      mainBkg: bg2,
      nodeBorder: accent,
      clusterBkg: css('--bg'),
      clusterBorder: css('--rule')
    }
  });
})();
