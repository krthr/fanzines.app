<script setup lang="ts">
import { computed } from 'vue'
import type { PersistenceStatus } from '~/composables/useZinePersistence.client'

// Shared by the editor top bar and the prerendered fallback in pages/editor.vue,
// so the static HTML and the hydrated editor show the same H1 and home link.
// Its styles live in main.css for the same reason.
const props = defineProps<{
  persistenceStatus?: PersistenceStatus
}>()

const { t } = useI18n()

const statusKey = computed(() => {
  switch (props.persistenceStatus) {
    case 'saving':
      return 'editor.brand.statusSaving'
    case 'saved':
      return 'editor.brand.statusSaved'
    case 'conflict':
      return 'editor.brand.statusConflict'
    case 'error':
      return 'editor.brand.statusError'
    case 'unavailable':
      return 'editor.brand.statusUnavailable'
    default:
      return 'editor.brand.status'
  }
})
</script>

<template>
  <div class="ed-brand">
    <NuxtLinkLocale to="/" class="ed-brand-mark" :aria-label="t('app.homeLabel')">
      <UIcon class="ed-brand-icon" name="i-lucide-scissors" aria-hidden="true" />
    </NuxtLinkLocale>
    <div class="ed-brand-text">
      <h1 class="ed-brand-name">
        {{ t('editor.brand.title') }}
      </h1>
      <p
        class="ed-brand-status"
        :class="{
          'is-error': persistenceStatus === 'error'
            || persistenceStatus === 'unavailable'
            || persistenceStatus === 'conflict'
        }"
        :aria-live="persistenceStatus !== undefined ? 'polite' : undefined"
      >
        {{ t(statusKey) }}
      </p>
    </div>
  </div>
</template>
