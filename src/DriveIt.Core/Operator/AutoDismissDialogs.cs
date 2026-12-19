using System.Text.Json;

namespace DriveIt.Core.Operator;

/// <summary>
/// Auto-dismiss Revit dialogs (spec #33 work unit C, decision #111): <c>autoDismissDialogs</c> in <c>settings.json</c>
/// in the Drive-It data directory, written by <c>operator.js settings set-auto-dismiss-dialogs on|off</c>
/// (server/settings.js, which holds the same rule). Only a stored <c>true</c> is on; a missing, malformed or unreadable
/// value is off. The add-in reads it once per Drive-It request, at the first Revit dialog that request meets, to
/// decide whether to answer it. Nothing an agent calls through MCP writes it.
/// </summary>
public static class AutoDismissDialogs
{
    public const string PropertyName = "autoDismissDialogs";

    /// <summary>The drawer row's help text (spec #33 "C: Auto-dismiss Revit dialogs setting").</summary>
    public const string HelpText =
        "While Drive-It runs a script, answer Revit dialogs with OK, or Cancel if OK is not accepted. " +
        "A dialog neither clears stays open for you.";

    /// <summary>The setting in <paramref name="dataDirectory"/>.</summary>
    public static bool Read(string dataDirectory, Func<string, string>? readAllText = null)
    {
        try
        {
            var text = (readAllText ?? File.ReadAllText)(Path.Combine(dataDirectory, ScriptTimeLimit.FileName));
            using var document = JsonDocument.Parse(text);
            return document.RootElement.ValueKind == JsonValueKind.Object
                && document.RootElement.TryGetProperty(PropertyName, out var value)
                && value.ValueKind == JsonValueKind.True;
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException or ArgumentException)
        {
            return false;
        }
    }

    /// <summary>The setting for the installed Drive-It this assembly belongs to (<see cref="OperatorLocator.DataDirectory"/>).</summary>
    public static bool Read(OperatorHost host) => Read(OperatorLocator.DataDirectory(host), host.ReadAllText);
}
