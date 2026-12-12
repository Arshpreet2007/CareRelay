// Local Firebase Emulator Suite settings. Firebase API keys are public client
// identifiers; the demo key works only with the local Auth emulator.
window.CARE_RELAY_CONFIG = Object.freeze({
  projectId: "care-relay-demo",
  apiBaseUrl: "http://127.0.0.1:5001/care-relay-demo/us-central1/api",
  authBaseUrl: "http://127.0.0.1:9099",
  authApiKey: "demo-key",
  emulator: true,
  // Campus-approved values for a real institution. Leave blank for the local demo.
  support: Object.freeze({
    urgentHelpUrl: "",
    monitoringHours: "",
    responseAim: "",
  }),
});
