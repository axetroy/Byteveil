import type { Theme } from "vitepress";
import DefaultTheme from "vitepress/theme";

import "./custom.css";
import Layout from "./Layout.vue";
import Playground from "./components/Playground.vue";
import BenchmarkTable from "./components/BenchmarkTable.vue";
import HomeShowcase from "./components/home/HomeShowcase.vue";
import PlaygroundShowcase from "./components/playground/PlaygroundShowcase.vue";

export default {
  extends: DefaultTheme,
  Layout,
  enhanceApp({ app }) {
    app.component("Playground", Playground);
    app.component("BenchmarkTable", BenchmarkTable);
    app.component("HomeShowcase", HomeShowcase);
    app.component("PlaygroundShowcase", PlaygroundShowcase);
  },
} satisfies Theme;
