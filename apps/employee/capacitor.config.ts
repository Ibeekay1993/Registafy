import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'io.registafy.employee',
  appName: 'Registafy',
  webDir: 'dist',
  server: {
    url: 'https://registafy.netlify.app/employee',
    cleartext: false,
    allowNavigation: [
      'registafy.netlify.app',
      '*.neon.tech',
    ],
  },
  plugins: {
    SplashScreen: {
      launchAutoHide: true,
      backgroundColor: '#143b32',
      showSpinner: false,
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#143b32',
    },
  },
}

export default config
