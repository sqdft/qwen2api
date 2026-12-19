import { createApp } from 'vue'
import { createI18n } from 'vue-i18n'
import router from './routes/index.js'
import App from './App.vue'
import zh from './locales/zh.json'
import en from './locales/en.json'
import './style.css'
import { initTheme, getLocale } from './utils/theme.js'

// 在挂载前定好主题与品牌变量，避免首屏闪白
initTheme()

const i18n = createI18n({
  locale: getLocale(),
  fallbackLocale: 'zh',
  messages: { zh, en },
  globalInjection: true
})

createApp(App)
  .use(i18n)
  .use(router)
  .mount('#app')
