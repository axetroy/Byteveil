<script setup lang="ts">
import DefaultTheme from "vitepress/theme";

import AppearanceSwitch from "./components/AppearanceSwitch.vue";
import LanguageSwitch from "./components/LanguageSwitch.vue";

const { Layout } = DefaultTheme;
</script>

<template>
  <Layout>
    <template #nav-bar-content-after>
      <AppearanceSwitch />
      <LanguageSwitch />
    </template>
    <template #nav-screen-content-after>
      <AppearanceSwitch mobile />
      <LanguageSwitch mobile />
    </template>
  </Layout>
</template>
