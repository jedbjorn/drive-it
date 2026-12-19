using System.Text.Json.Serialization;

namespace DriveIt.Revit.Broker;

/// <summary>One Revit dialog met while Drive-It served a request (spec #33 "Auto-dismiss Revit dialogs").</summary>
public sealed class DialogRecord
{
    public const string Ok = "ok";
    public const string Cancel = "cancel";
    public const string LeftForUser = "left_for_user";

    /// <summary>Revit's id for the dialog; empty for a standard message box or a task dialog without one.</summary>
    public string DialogId { get; set; } = "";

    /// <summary>The task dialog's or message box's text, truncated; null when Revit gives none (a plain dialog box).</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.Never)]
    public string? Message { get; set; }

    /// <summary><see cref="Ok"/>, <see cref="Cancel"/> or <see cref="LeftForUser"/>.</summary>
    public string Answer { get; set; } = "";
}

/// <summary>
/// The gate for Auto-dismiss Revit dialogs (spec #33 "Design: auto-dismiss", decision #111). Each broker
/// <c>IExternalEventHandler.Execute</c> (request, hold, documents) opens a scope on entry and closes it in a
/// <c>finally</c>, so a hold is covered for its whole duration. Revit raises <c>DialogBoxShowing</c> on its own thread,
/// the same thread the handlers run on. With no scope open, or with the setting off, a dialog is not touched at all.
/// Otherwise it is answered OK (1) first, then Cancel (2) if Revit did not accept OK; if neither is accepted it is left
/// for the user. Each dialog met inside a scope is recorded there for the request's response or hold summary.
/// This class holds no Revit types, so its rules are unit-tested without Revit; App.cs adapts the Revit event to it.
/// </summary>
public static class DialogGate
{
    /// <summary>The IDOK and IDCANCEL result codes; a task dialog's OK and Cancel buttons use the same ids.</summary>
    public const int OkResult = 1;
    public const int CancelResult = 2;

    /// <summary>Longest message kept on a record, in characters.</summary>
    public const int MaximumMessageLength = 500;

    private static readonly object Lock = new();
    private static readonly List<Scope> Open = [];

    /// <summary>
    /// Reads the user's setting (App.cs: <c>AutoDismissDialogs.Read</c> for the install). Read once per scope, at its
    /// first dialog; a read that throws counts as off.
    /// </summary>
    public static Func<bool> Setting { get; set; } = () => false;

    /// <summary>True while a broker handler is serving a Drive-It request.</summary>
    public static bool IsOpen
    {
        get
        {
            lock (Lock)
                return Open.Count > 0;
        }
    }

    /// <summary>
    /// Opens the gate for one handler's Execute. <paramref name="sink"/>, when given, receives this scope's records
    /// (a hold's summary); otherwise read them from <see cref="Scope.Dialogs"/>.
    /// </summary>
    public static Scope Enter(List<DialogRecord>? sink = null)
    {
        var scope = new Scope(sink ?? []);
        lock (Lock)
            Open.Add(scope);
        return scope;
    }

    /// <summary>
    /// A Revit dialog is about to show. Returns null when it was not touched: no Drive-It request is being served, or
    /// the setting is off. Otherwise answers it (OK, then Cancel, else leaves it) through
    /// <paramref name="overrideResult"/>, records it in the innermost open scope and returns the record. The id and
    /// message are read only when the dialog is answered.
    /// </summary>
    public static DialogRecord? Answer(Func<int, bool> overrideResult, Func<string?> dialogId, Func<string?> message)
    {
        Scope scope;
        lock (Lock)
        {
            if (Open.Count == 0)
                return null;
            scope = Open[^1];
        }
        if (!scope.SettingOn())
            return null;

        var answer = Try(overrideResult, OkResult) ? DialogRecord.Ok
            : Try(overrideResult, CancelResult) ? DialogRecord.Cancel
            : DialogRecord.LeftForUser;
        var record = new DialogRecord
        {
            DialogId = Read(dialogId) ?? "",
            Message = Truncate(Read(message)),
            Answer = answer,
        };
        scope.Add(record);
        return record;
    }

    /// <summary>A message as recorded: trimmed, null when empty, cut to <see cref="MaximumMessageLength"/> with an ellipsis.</summary>
    public static string? Truncate(string? message)
    {
        var text = message?.Trim();
        if (string.IsNullOrEmpty(text))
            return null;
        return text.Length <= MaximumMessageLength ? text : text[..(MaximumMessageLength - 1)].TrimEnd() + "…";
    }

    private static bool Try(Func<int, bool> overrideResult, int result)
    {
        try
        {
            return overrideResult(result);
        }
        catch (Exception)
        {
            // Revit refused the value; the next answer is tried.
            return false;
        }
    }

    private static string? Read(Func<string?> read)
    {
        try
        {
            return read();
        }
        catch (Exception)
        {
            return null;
        }
    }

    private static void Exit(Scope scope)
    {
        lock (Lock)
            Open.Remove(scope);
    }

    /// <summary>One handler's Execute; dispose it in a finally.</summary>
    public sealed class Scope : IDisposable
    {
        private readonly List<DialogRecord> records;
        private bool? settingOn;
        private bool disposed;

        internal Scope(List<DialogRecord> records) => this.records = records;

        /// <summary>The dialogs met in this scope, or null when there were none (the response then omits them).</summary>
        public List<DialogRecord>? Dialogs
        {
            get
            {
                lock (Lock)
                    return records.Count == 0 ? null : [.. records];
            }
        }

        internal bool SettingOn()
        {
            if (settingOn is { } known)
                return known;
            bool on;
            try
            {
                on = Setting();
            }
            catch (Exception)
            {
                on = false;
            }
            settingOn = on;
            return on;
        }

        internal void Add(DialogRecord record)
        {
            lock (Lock)
                records.Add(record);
        }

        public void Dispose()
        {
            if (disposed)
                return;
            disposed = true;
            Exit(this);
        }
    }
}
