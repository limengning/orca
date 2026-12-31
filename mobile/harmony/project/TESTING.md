# HarmonyOS testing

## Migration regression

Tested the signed debug HAP on a hidden Mate 90 Pro emulator (API 26.0.1, two vCPUs,
366 × 810 CSS-pixel viewport). ArkWeb debugging was enabled only in the disposable debug build.
The test paired with two headless Orca instances with separate profiles and seeded folder workspaces.

| Area                                                       | Result                                                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Install, launch, invalid paste code                        | Pass                                                                                                          |
| Two real E2EE pairings, workspace list, and host switching | Pass                                                                                                          |
| Background/resume and force-stop/restart                   | Pass; host requests resume and last computer reconnects                                                       |
| Encrypted draft and cache bridge                           | Pass; ordered reads, host isolation and on-disk draft restore                                                 |
| Forget a computer                                          | Pass; its pairing and draft rows are removed; the other pairing remains                                       |
| Host file download and cancellation                        | Pass; cancel prevents handoff and a subsequent multi-chunk download succeeds                                  |
| PDF/Office preview, system share, clipboard image          | Pass; tested with seeded files and a deliberately invalid chunk offset                                        |
| Save image and video                                       | Pass; consent dialog accepted and the native write completed for both                                         |
| Shared-agent bridge                                        | Pass for unknown-share refusal; no real shared-agent account or Relay delivery exercised                      |
| Push registration and delivery protocol                    | Pass in local wire checks with a simulated provider, including revoke, retry and invalid-token classification |
| Push tap                                                   | Pass for a synthetic OS Want opening the matching workspace; not a live Huawei delivery                       |

Desktop and mobile type checks and lint on changed TypeScript/JavaScript files passed. The unsigned
release build is separate from the signed debug HAP. Also verify legacy-pairing migration,
camera/microphone flows and tablet rotation on representative devices before claiming full
platform parity.

## Phone integration

Tested on an HBN-AL00 (API 26). `devecocli` generated the debug signing materials for
`site.6980.orca` and built the signed HAP. After signing with a Push Kit-enabled profile and a
different certificate, the phone required a clean install. Pairing again and running a desktop
RPC over Wi-Fi succeeded.

| Area                  | Result                                                                                                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Relay switching       | Pass on retry with the earlier debug signature; desktop RPC succeeded on Wi-Fi LAN, cellular Relay and Wi-Fi LAN again                                                  |
| Shared-agent delivery | Blocked; listing succeeded, but the test account had no accepted shares or pending invitations                                                                          |
| Huawei Push Kit       | The phone enabled notifications and obtained a real token. Installed desktop Orca 1.4.327 rejected the `harmony` platform, and the test send returned `not_registered`. |

The first AppGallery build disables Huawei push by default. Verified the unsigned `site.6980.orca`
release `.app` and checked its shell with two seeded pairings and existing push preferences: the
paired-computer list rendered without notification controls or native push calls. Verify actual
shared-agent delivery with an accepted test share before signing the release.

Before enabling Huawei push in a later build, verify delivery and tap routing with a compatible
desktop build and a gateway configured for Huawei Push Kit.

## Initial shell baseline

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
