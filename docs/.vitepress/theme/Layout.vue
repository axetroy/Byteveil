<script setup lang="ts">
import DefaultTheme from "vitepress/theme";

import LanguageSwitch from "./components/LanguageSwitch.vue";

const { Layout } = DefaultTheme;
</script>

<template>
  <Layout>
    <template #nav-bar-content-after>
      <LanguageSwitch />
    </template>
    <template #nav-screen-content-after>
      <LanguageSwitch mobile />
    </template>
  </Layout>
</template>
