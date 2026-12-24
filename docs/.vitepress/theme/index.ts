import type { Theme } from "vitepress";
import DefaultTheme from "vitepress/theme";

import "./custom.css";
import Layout from "./Layout.vue";
import Playground from "./components/Playground.vue";
import BenchmarkTable from "./components/BenchmarkTable.vue";

export default {
  extends: DefaultTheme,
  Layout,
  enhanceApp({ app }) {
    app.component("Playground", Playground);
    app.component("BenchmarkTable", BenchmarkTable);
  },
} satisfies Theme;
