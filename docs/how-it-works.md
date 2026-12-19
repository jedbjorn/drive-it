# How it works

Document targets, the workspace and run history, and how a Revit session is selected. For the overview of the server, named pipe and add-in, see [How it works in the README](../README.md#how-it-works).

## Document targets

A task is tied to the documents it starts with. When you name what to work on, the agent reads the open documents, tells you their titles, and names them as `targets` on every run of the task, so switching windows in Revit while it works does not move the task to another model. A run changes only its targets and the documents it opens or creates: a change, save or close of any other open document is refused with `document_not_targeted`, and that document is left as it was. Run history in the Drive-It window shows each run's target titles.

## Workspace and run history

Every install starts with the workspace `C:\DriveIt\default`, created and selected when no workspace is set yet; an existing choice is kept on upgrade, and the folder is left in place on uninstall. Select a different workspace in the Drive-It window (Start Menu, or **Add-Ins › Drive-It** in Revit) at any time. During development, the equivalent direct commands are:

```powershell
node server/operator.js workspace set C:\DriveIt
node server/operator.js workspace get
```

The workspace is Drive-It's home folder: it holds the [script library](script-library.md), and each receipt records the `workspaceRoot` the run started under. It is not a boundary. A script reads, creates, overwrites, renames, moves, and deletes any path the signed-in Windows user can reach, inside the workspace or outside it, and nothing waits for a person in the Drive-It window. Windows file permissions still apply. Links and junctions are resolved at the point of use, and the receipt lists every file a run touched by its resolved path. What decides whether a script may run at all is your agent app's own tool approval: Claude Code, Codex and the other clients show the code of each `execute_script` call before it runs, unless you set them to allow it always.

Earlier releases asked for a one-time approval in the Drive-It window before a run reached outside the workspace; that step is gone. Their receipts still read: run history shows such a run as `pending` or `denied`, and calling `execute_script` again with a `pending` run's `idempotencyKey` and the same request runs it. A `decisions` folder those releases left in the data directory is ignored and not deleted.

Changing the workspace affects future operations; existing receipts retain their originating root.

Run history remains local to the Windows user and is available after a root change:

```powershell
node server/operator.js history list
node server/operator.js history get <run-id>
```

Completed idempotent requests return their original receipt without repeating effects. Receipts distinguish failed, timed-out, partially applied, and succeeded runs, and, from earlier releases, pending and denied ones.

## Use

`get_revit_session({})` shows the current Windows user's Revit processes, including copies of the same year and instances whose add-ins do not answer. The `sessions` list groups open documents by `processId` when there are several instances or the sole add-in does not answer. Each active marker belongs to that instance. `openDocuments: []` means no documents are open and `null` means the list could not be read. An incomplete Windows inventory is marked in the result.

The agent matches the requested model by title or path and uses that `processId` and its document ID for scripts and captures. A sole connected instance still gives the full session details directly. When a session problem affects the requested model, the agent checks what you see and rechecks the existing instance before pausing.

A successful session response contains the selected Revit process and its version information (`"2026"` or `"2027"`):

```json
{
  "processId": 12345,
  "version": "2026",
  "build": "26.4.10.51"
}
```

If the connection fails, check that the process ID belongs to Revit and that the Drive-It add-in loaded successfully.

## Revit dialogs

Drive-It never answers or dismisses a Revit dialog. A modal dialog or error message blocks Revit, so a Drive-It request waits until its time limit runs out, and `get_revit_session` reports that the add-in does not answer or that the open documents could not be read. Drive-It cannot tell a dialog from another stall. In those cases the tool result tells the agent that a Revit error or dialog may be open, and to ask you to check Revit, close it, and then retry. Close the dialog in Revit and the agent can call the tool again. A run whose Revit call is stuck behind a dialog still returns: once the run's time limit and a 30-second margin have passed, Drive-It ends it as timed out and lets go of Revit, and the receipt says what is known. If the script failed or ran out of time, Revit is expected to roll back the run's changes since its last save once the dialog is closed, but nothing confirms it. If the script had finished and Drive-It had asked Revit to keep its changes, Revit may still keep them, so the outcome is unknown and the agent checks the model before repeating a change. A dry run in that state reads as not rolled back. Until Revit is free, other requests find the add-in busy and get the same advice. The same applies when a dialog is already open as a run starts: Revit cannot begin the run, which ends as timed out with the same advice.

A modal Revit dialog or error message blocks Revit until someone answers it. By default Drive-It does not answer or dismiss Revit dialogs, so a Drive-It request that meets one waits until its time limit runs out, and `get_revit_session` reports that the add-in does not answer or that the open documents could not be read. Drive-It cannot tell a dialog from another stall. In those cases the tool result tells the agent that a Revit error or dialog may be open, and to ask you to check Revit, close it, and then retry. Close the dialog in Revit and the agent can call the tool again.

**Auto-dismiss Revit dialogs**, a switch in the Drive-It window's settings drawer below Require dry run, lets Drive-It answer them instead. It ships off. Turn it on in the drawer or with `node server/operator.js settings set-auto-dismiss-dialogs on` (`off` turns it off); it is stored as `autoDismissDialogs` in `settings.json`, `get_revit_session` reports it, and no tool the agent calls can change it. While it is on, and only while the add-in is serving a Drive-It request (a script run for its whole length, a capture, or a read of the open documents), each Revit dialog is answered **OK**; if Revit does not accept OK it is answered **Cancel**; a dialog neither clears stays open for you, and the hint above still applies. A dialog shown outside a Drive-It request, while you work in Revit yourself or already open before the request began, is never touched. The run's receipt lists each dialog it met in `dialogs`, with Revit's dialog id, its text when Revit gives one, and the answer (`ok`, `cancel` or `left_for_user`). A run that fails, or is a dry run, is still rolled back as usual, including model changes that followed an OK; an effect outside the model, such as a file Revit wrote, is not undone. Revit's failure warnings and errors during a run are handled as before and listed in `warnings`. The setting works the same in standard and Dev Mode.
