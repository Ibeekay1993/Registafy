# Registafy Employee — Android APK, iOS & PWA Guide

## 1. Works free right now: Installable PWA (Android & iPhone)
Workers can install Registafy straight from their browser with zero app-store fees:
- **Android (Chrome):** Open `https://registafy.netlify.app/employee` → menu `⋮` → **Install app** (or **Add to Home screen**).
- **iPhone (Safari):** Open `https://registafy.netlify.app/employee` → **Share** → **Add to Home Screen**.

## 2. Android APK (100% free via GitHub Actions)
A manual GitHub Actions workflow is ready at `.github/workflows/mobile-android.yml`:
1. Go to GitHub → **Actions** → **Build Android APK (Registafy Employee)**.
2. Click **Run workflow** on `main`.
3. Download **`registafy-employee-debug-apk`** from the completed run artifacts and install it on Android test phones.

> For Google Play Store release (signed `.aab`), you will need a release keystore and a one-time Google Play Developer account (\$25).

## 3. iOS Package (`.ipa` / TestFlight / App Store)
Capacitor config (`capacitor.config.ts`) is already configured for `io.registafy.employee`. Building a real `.ipa` requires:
- A Mac with **Xcode** (or a macOS CI runner like Codemagic / GitHub macOS runner)
- An **Apple Developer Program** account (\$99/year) for signing, TestFlight, and App Store distribution.

Commands on macOS:
```bash
pnpm --filter @registafy/employee build
cd apps/employee
npm install --no-save @capacitor/core @capacitor/cli @capacitor/ios
npx cap add ios
npx cap sync ios
npx cap open ios
```
