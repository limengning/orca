# HarmonyOS emulator testing

Validated the signed entry HAP built from `63409233a09` on the Mate 90 Pro
emulator with a clean install. The app installed, launched, and connected to a
disposable Orca desktop runtime over E2EE v2.

| Area                                   | Result                                                  |
| -------------------------------------- | ------------------------------------------------------- |
| Install and launch                     | Pass                                                    |
| Scan screen open and cancel            | Pass                                                    |
| Paste-code screen navigation and input | Pass                                                    |
| Invalid pairing code                   | Pass; shows the invalid-code alert                      |
| Real desktop pairing                   | Pass                                                    |
| Workspace render                       | Pass                                                    |
| Return to the saved host               | Pass                                                    |
| Background and resume                  | Pass                                                    |
| Saved pairing persistence              | Pass                                                    |
| Reconnect                              | Pass                                                    |
| Force stop and restart                 | Pass; pairing persisted and reconnected                 |
| Crash monitoring                       | Pass; no app crash, fatal, or exception entries         |
| Memory                                 | Pass; main PSS about 179 MB and render PSS about 202 MB |
| Rotation                               | Inconclusive; emulator display stayed portrait          |

The rotation input was accepted by the emulator tooling, but the display
resolution remained `1280x2832`, so the app was not exercised in landscape.
Signing artifacts, generated rawfile resources, and the HAP remain local.
