@echo off
type "C:\Users\computer\Desktop\test_PLUGINS\AndroidCraft\sdk-yes.txt" | "C:\Users\computer\Desktop\test_PLUGINS\AndroidCraft\sdk\cmdline-tools\latest\bin\sdkmanager.bat" --install platform-tools platforms;android-34 emulator "system-images;android-34;default;x86_64"
