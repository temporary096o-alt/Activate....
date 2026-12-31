@echo off
rem CowAgent Companion Gradle Wrapper launcher (Windows).
setlocal
set APP_HOME=%~dp0
set CLASSPATH=%APP_HOME%gradle\wrapper\gradle-wrapper.jar

if not exist "%CLASSPATH%" (
  echo gradle\wrapper\gradle-wrapper.jar is missing.
  echo Open android-companion\ in Android Studio ^(it syncs automatically^),
  echo or run: gradle wrapper --gradle-version 8.7
  where gradle >nul 2>nul
  if %ERRORLEVEL% EQU 0 (
    gradle -p "%APP_HOME%" %*
    exit /b %ERRORLEVEL%
  )
  exit /b 1
)

if defined JAVA_HOME (
  set JAVACMD=%JAVA_HOME%\bin\java.exe
) else (
  set JAVACMD=java
)

"%JAVACMD%" -Xmx2048m -classpath "%CLASSPATH%" org.gradle.wrapper.GradleWrapperMain %*
