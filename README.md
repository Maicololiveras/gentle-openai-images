# Gentle OpenAI Images

Generate a PNG from Gentle Shell, `gs`, or `gs-p` without changing your chat model or login. The tool uses the OpenAI Images API and asks for approval before its first image request in each live chat.

## Install

Choose the launcher you use; these commands target the stable and preview installations separately. Stable `gs` and Gentle Shell GPUI share installed packages. Close and start a new agent after installing.

```sh
gs install git:github.com/Maicololiveras/gentle-openai-images@v0.3.0
gs-p install git:github.com/Maicololiveras/gentle-openai-images@v0.3.0
```

To upgrade from v0.2.0, remove `git:github.com/Maicololiveras/gentle-openai-images@v0.2.0` with the same launcher's `remove` command, then install the v0.3.0 source above. If you installed in both stable and preview, upgrade each separately.

When working from a checkout before a release, replace the Git source with its absolute local path. On Pi without Gentle Shell, use `pi install` with the same Git source. This package requires Node 24 for local development and targets the tested Pi 1.5 and 1.8 host APIs.

## Use `generate_image`

`generate_image` is an independent tool for Gentle Shell and Pi. It accepts a text `prompt` and an optional simple PNG `filename`, such as `poster.png`. If you leave out the filename, the tool generates one. Each approved tool call requests one 1024×1024 PNG from `gpt-image-2.5-flare`. The optional `quality` accepts exactly `low` (the default) or `medium` for more detail. The tool returns a relative path such as `artifacts/poster.png`; it does not replace existing files or follow an `artifacts` symlink or junction.

Up to two images with different destination filenames can generate in parallel per workspace in the same process. The tool reserves each destination before approval, treating case variants of a filename as the same on Windows. A duplicate destination or third concurrent call is rejected without a request to OpenAI; the tool does not queue or retry it. This is an in-process guard, not a cross-process lock. Separate processes may both send a request for the same filename, but the final exclusive write will not overwrite an existing file.

For example, ask Gentle Shell: “Generate two café poster concepts and save them as separate PNGs.” Approve the first prompt to allow this live chat to make subsequent image requests without another dialog. Each image prompt goes to OpenAI and may use API credits. The approval stays in memory only; it is not shared with another chat, a resumed or forked chat, or another API key or workspace. Use `/images-revoke` to revoke it before the next request. A later request after revocation needs a fresh approval.

No image request is made at startup or in headless mode, or if you decline, cancel before dispatch, or have no image API key. Failed requests are not retried. Canceling or revoking can stop local processing but cannot undo a request already sent.

### Preview the result

GPUI receives a PNG preview in the tool result for files up to 2 MiB. Expand the tool result if it is collapsed. The regular chat-model context gets the saved path, not the preview bytes; the UI's transcript can retain the preview. Larger files are still saved unchanged and the tool returns their path.

## Start with a dedicated API key

The tool reads only `OPENAI_IMAGE_API_KEY` from the running process environment. It does not use `/login`, OpenAI or Codex OAuth or `OPENAI_API_KEY`. **Do not paste a password or API key into chat or the terminal `/login` dialog.** The installed login prompt is not safe for this handoff.

In a trusted PowerShell window, use a masked prompt and scope the key to the shell and the new process it launches. Close the shell after use. The following example requires a fresh shell that does not already have `OPENAI_IMAGE_API_KEY`:

```powershell
$secret = Read-Host 'OpenAI Images API key' -AsSecureString
try {
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try {
        $env:OPENAI_IMAGE_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    gs # Use gs-p instead to launch the preview runtime.
} finally {
    Remove-Item Env:OPENAI_IMAGE_API_KEY -ErrorAction SilentlyContinue
    $secret.Dispose()
}
```

This keeps the key out of the command line and command history; the launched process still needs the key in its environment. Do not print the variable, persist it in a profile or settings, or run other untrusted processes from that shell while it is set.

Stable `gs` and GPUI share the stable packages, but package sharing does **not** share process environments. An already running GPUI will not see a key set in PowerShell. To use the tool in GPUI, its new process must be launched from an environment that contains the key; opening a window in an already running instance does not refresh it. `gs-p` uses a separate preview runtime. Start that process with the key too; it does not inherit any settings from an already running `gs`.

## Billing

OpenAI Images uses API credits from the organization that owns the key. An OpenAI chat or Codex OAuth login does not authenticate this tool. Eligible ChatGPT Pro and Business subscribers can [claim included API credits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits), including credits for image generation. Use a project key from the linked API organization. A model may still require project allowlisting and API organization verification; seeing it in the catalog does not prove it can generate an image.

To avoid extra charges, leave auto-reload off and do not add paid credits. If the organization has no credit balance left, requests stop. One chat approval can cover multiple billable generations; declining it sends nothing. Revocation does not reverse requests already sent.

## Local development

Run `npm test` under Node 24. The suite mocks fetch and never sends a request to OpenAI. Set `GENTLE_IMAGES_KEEP_TEST_TMP=1` to retain temporary test workspaces for inspection. To uninstall the extension, use `gs remove` or `gs-p remove` with the same install source.

## Security boundary

Install only in workspaces you trust. The tool revalidates the workspace directory before creating an artifact, rejects traversal and links, and opens the destination exclusively. It does not defend against a separate hostile operating-system process with permission to replace directories during filesystem syscalls. Never send sensitive prompts without permission.
