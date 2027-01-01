import { defineConfig } from "vitepress";
import type { DefaultTheme } from "vitepress";

/**
 * 文档部署在 GitHub Pages 的项目路径下。CI 会通过 configure-pages 注入
 * DOCS_BASE（形如 `/Byteveil`），本地开发默认使用 `/Byteveil/`。
 */
const base = `${(process.env.DOCS_BASE ?? "/Byteveil/").replace(/\/+$/, "")}/`;

/**
 * 首次访问时按浏览器语言跳转；用户手动切换后写入 localStorage，
 * 后续不再自动跳转，避免覆盖显式选择。
 */
const languageRedirect = `(function () {
  try {
    var key = "byteveil-lang";
    var saved = localStorage.getItem(key);
    var base = ${JSON.stringify(base)};
    var enBase = base + "en/";
    var path = window.location.pathname;
    var inEn = path === enBase.slice(0, -1) || path.indexOf(enBase) === 0;
    var lang = (navigator.languages && navigator.languages[0]) || navigator.language || "zh";
    var systemEn = lang.toLowerCase().indexOf("zh") !== 0;
    var prefersEn = saved === "en" ? true : saved === "zh" ? false : systemEn;
    if (prefersEn === inEn) return;
    var rest = inEn ? path.slice(enBase.length) : path.slice(base.length);
    var target = prefersEn ? enBase + rest : base + rest;
    window.location.replace(target + window.location.search + window.location.hash);
  } catch {
    /* 隐私模式等场景下忽略，保持当前页面。 */
  }
})();`;

const searchTranslationsZh = {
  button: { buttonText: "搜索文档", buttonAriaLabel: "搜索文档" },
  modal: {
    displayDetails: "显示详情列表",
    resetButtonTitle: "清除查询条件",
    backButtonTitle: "返回",
    noResultsText: "没有找到结果：",
    footer: {
      selectText: "选择",
      selectKeyAriaLabel: "Enter",
      navigateText: "切换",
      navigateUpKeyAriaLabel: "上箭头",
      navigateDownKeyAriaLabel: "下箭头",
      closeText: "关闭",
      closeKeyAriaLabel: "Esc",
    },
  },
};

const searchTranslationsEn = {
  button: { buttonText: "Search docs", buttonAriaLabel: "Search docs" },
  modal: {
    displayDetails: "Display detailed list",
    resetButtonTitle: "Reset search criteria",
    backButtonTitle: "Back",
    noResultsText: "No results for",
    footer: {
      selectText: "to select",
      selectKeyAriaLabel: "Enter",
      navigateText: "to navigate",
      navigateUpKeyAriaLabel: "up arrow",
      navigateDownKeyAriaLabel: "down arrow",
      closeText: "to close",
      closeKeyAriaLabel: "Escape",
    },
  },
};

const englishThemeConfig = {
  nav: [
    { text: "Home", link: "/en/" },
    {
      text: "Guide",
      link: "/en/guide/getting-started",
      activeMatch: "/en/guide/",
    },
    { text: "Playground", link: "/en/playground" },
    { text: "Syntax", link: "/en/guide/supported-syntax" },
    { text: "Benchmark", link: "/en/guide/benchmark" },
  ],
  sidebar: {
    "/en/guide/": [
      {
        text: "Get Started",
        items: [
          { text: "Getting Started", link: "/en/guide/getting-started" },
          { text: "CLI", link: "/en/guide/cli" },
          { text: "Programmatic API", link: "/en/guide/api" },
          { text: "Build Plugins", link: "/en/guide/plugin" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "API Reference", link: "/en/guide/api-reference" },
          { text: "Compatibility", link: "/en/guide/compatibility" },
          { text: "Compilation Directives", link: "/en/guide/directives" },
          { text: "Supported Syntax", link: "/en/guide/supported-syntax" },
          { text: "Glossary", link: "/en/guide/glossary" },
          { text: "FAQ", link: "/en/guide/faq" },
        ],
      },
      {
        text: "Internals",
        items: [
          { text: "Architecture", link: "/en/guide/architecture" },
          { text: "Benchmark", link: "/en/guide/benchmark" },
        ],
      },
    ],
    "/en/playground/": [
      {
        text: "Playground",
        items: [{ text: "Playground", link: "/en/playground" }],
      },
    ],
  },
  search: {
    provider: "local",
    options: {
      translations: searchTranslationsEn,
    },
  },
  outline: { level: [2, 3], label: "On this page" },
  docFooter: { prev: "Previous", next: "Next" },
  darkModeSwitchLabel: "Appearance",
  lightModeSwitchTitle: "Switch to light theme",
  darkModeSwitchTitle: "Switch to dark theme",
  returnToTopLabel: "Return to top",
  sidebarMenuLabel: "Menu",
  editLink: {
    pattern: "https://github.com/axetroy/Byteveil/edit/main/docs/:path",
    text: "Edit this page on GitHub",
  },
  footer: {
    message: "Released under the MIT License",
    copyright: "Copyright © 2026 axetroy",
  },
} satisfies DefaultTheme.Config;

export default defineConfig({
  lang: "zh-CN",
  title: "Byteveil",
  description: "JavaScript 字节码虚拟化与混淆引擎",
  base,
  appearance: true,
  srcExclude: ["README.md"],
  head: [
    [
      "link",
      { rel: "icon", type: "image/svg+xml", href: `${base}favicon.svg` },
    ],
    ["script", {}, languageRedirect],
  ],
  locales: {
    root: {
      label: "简体中文",
      lang: "zh-CN",
    },
    en: {
      label: "English",
      lang: "en-US",
      link: "/en/",
      themeConfig: englishThemeConfig,
    },
  },
  themeConfig: {
    logo: "/logo.svg",
    siteTitle: "Byteveil",
    nav: [
      { text: "首页", link: "/" },
      {
        text: "指南",
        link: "/guide/getting-started",
        activeMatch: "/guide/",
      },
      { text: "Playground", link: "/playground" },
      { text: "语法支持", link: "/guide/supported-syntax" },
      { text: "性能基准", link: "/guide/benchmark" },
    ],
    sidebar: {
      "/guide/": [
        {
          text: "开始",
          items: [
            { text: "快速开始", link: "/guide/getting-started" },
            { text: "命令行（CLI）", link: "/guide/cli" },
            { text: "编程式 API", link: "/guide/api" },
            { text: "构建插件", link: "/guide/plugin" },
          ],
        },
        {
          text: "参考",
          items: [
            { text: "API 参考", link: "/guide/api-reference" },
            { text: "兼容性", link: "/guide/compatibility" },
            { text: "编译指令", link: "/guide/directives" },
            { text: "语法支持", link: "/guide/supported-syntax" },
            { text: "名词解释", link: "/guide/glossary" },
            { text: "常见问题（FAQ）", link: "/guide/faq" },
          ],
        },
        {
          text: "深入",
          items: [
            { text: "架构概览", link: "/guide/architecture" },
            { text: "性能基准", link: "/guide/benchmark" },
          ],
        },
      ],
      "/playground/": [
        {
          text: "Playground",
          items: [{ text: "在线 Playground", link: "/playground" }],
        },
      ],
    },
    socialLinks: [
      { icon: "github", link: "https://github.com/axetroy/Byteveil" },
    ],
    search: {
      provider: "local",
      options: {
        locales: {
          root: { translations: searchTranslationsZh },
          en: { translations: searchTranslationsEn },
        },
      },
    },
    outline: { level: [2, 3], label: "本页目录" },
    docFooter: { prev: "上一篇", next: "下一篇" },
    darkModeSwitchLabel: "外观",
    lightModeSwitchTitle: "切换到明亮主题",
    darkModeSwitchTitle: "切换到暗色主题",
    returnToTopLabel: "回到顶部",
    sidebarMenuLabel: "菜单",
    externalLinkIcon: true,
    editLink: {
      pattern: "https://github.com/axetroy/Byteveil/edit/main/docs/:path",
      text: "在 GitHub 上编辑此页",
    },
    footer: {
      message: "基于 MIT 许可证发布",
      copyright: "Copyright © 2026 axetroy",
    },
  },
});
