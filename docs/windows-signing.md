# Windows production signing

Both ZIPs require embedded Authenticode signatures on every executable. The workflow uses an explicit list of eight files. Review any new executable before updating the list and its test. Missing configuration, failed signing, an invalid timestamp, an unexpected publisher or an unverified archive stops publication. The updater manifest HMAC is a separate optional mechanism.

## One-time setup

1. Follow the [Microsoft setup guide](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart). Complete identity validation in the Azure portal, then create a Public Trust signing profile under the approved publisher. Use the regional endpoint from the account overview.
2. Create a dedicated Microsoft Entra application and service principal. Grant only **Artifact Signing Certificate Profile Signer** at the individual profile scope following [Microsoft role assignment instructions](https://learn.microsoft.com/en-us/azure/artifact-signing/tutorial-assign-roles).
3. Add a federated credential to that application with issuer `https://token.actions.githubusercontent.com`, audience `api://AzureADTokenExchange` and subject `repo:LuminaraDigital@232495720/Luminara-Browser@1464821406:environment:windows-signing`. This repository uses immutable IDs. Recheck the prefix with `gh api repos/LuminaraDigital/Luminara-Browser/actions/oidc/customization/sub` after a transfer. The GitHub environment permits only the main branch and v* tags. Restrict tag creation and workflow edits to trusted maintainers.
4. Set these **repository Actions variables** in [GitHub settings](https://github.com/LuminaraDigital/Luminara-Browser/settings/variables/actions). The build and verification jobs read them outside the signing environment. No PFX, passwords or private keys are required.

| Variable | Value |
| --- | --- |
| AZURE_CLIENT_ID | Application client ID |
| AZURE_TENANT_ID | Directory ID |
| AZURE_SUBSCRIPTION_ID | Subscription containing the signing profile |
| WINDOWS_SIGNING_ENDPOINT | Regional HTTPS endpoint from the signing account |
| WINDOWS_SIGNING_ACCOUNT | Account resource name |
| WINDOWS_SIGNING_PROFILE | Public Trust certificate profile name |
| WINDOWS_PUBLISHER_SUBJECT | Exact full certificate subject as reported by Windows, including organisation and country |

Use a non-release test file signed with the approved profile to establish the expected subject. Check the publisher against the approved legal identity. Do not copy the subject of an arbitrary binary or pin a short-lived leaf thumbprint.

## Operation

Push a vMAJOR.MINOR.PATCH tag on main. For a retry, select the release workflow on main and enter the existing tag. The workflow checks the application source against that tag. Prefer a new version for a previously public release so existing checksums stay reproducible. Do not rerun pre-signing historical workflows or upload binaries manually.

The signing job uses Azure OIDC and SHA-256 RFC 3161 timestamps. The verification job reconstructs both packages, checks the embedded signatures with PowerShell and SignTool, runs the desktop smoke test, then calculates new archive checksums. Only the final job can publish. It rechecks both archives immediately before upload.

Run `pwsh -File luminara-shell/scripts/test-windows-release.ps1` on a Windows SDK host to exercise valid signatures, wrong publisher, tampering and missing files. To check a downloaded pair, run `./luminara-shell/scripts/windows-release.ps1 verify ./packages ./fresh-output -Publisher $expectedSubject` in PowerShell. Supply a new output directory each time.
