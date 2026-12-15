/* =====================================================================
   Build-time configuration.

   Leave every key empty in the source tree. The build script injects the
   real keys into the copy that goes inside the .exe:

       powershell -ExecutionPolicy Bypass -File desktop\build.ps1 -GroqKey "gsk_..." -GeminiKey "AQ...." -ClaudeKey "sk-ant-..."

   Any one key is enough. Groq and Gemini are free and cover for each
   other; Claude is paid, so it is used only when provider says 'claude'
   or it holds the only key. When any key is baked in, every API-key
   setting in the app is hidden.

   Hosted copies set relay to the path of the server relay that holds the
   keys (e.g. '/api'); see hosting/HOSTING.md. Setting relay also hides
   every API-key setting for good: the keys live in the host's environment
   variables, so a visitor is never asked for one. If the relay turns out
   to hold no key, the app says AI rewriting is off instead of asking.

   Note: a key embedded here is readable by anyone who has the .exe.
   Use keys you are willing to have extracted, and revoke them if they
   spread further than you intended.
   ===================================================================== */
window.APP_CONFIG = {
  groqKey: '',
  groqModel: 'openai/gpt-oss-120b',
  geminiKey: '',
  geminiModel: 'gemini-3.8-flash',
  claudeKey: '',
  claudeModel: 'claude-opus-5-5',
  provider: '',        // '' = first provider that has a key, free ones first
  relay: ''            // '' = call the providers directly from the browser
};
