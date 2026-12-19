using System.Text.Json;
using DriveIt.Core.Operator;
using DriveIt.Revit.Broker;

namespace DriveIt.Core.Tests;

/// <summary>
/// Spec #33 work unit C (decision #111): the setting's reader, the window's client, and the add-in's dialog gate.
/// The gate's rules hold no Revit types, so they run here with a stand-in for <c>OverrideResult</c>; Revit's own
/// acceptance of OK and Cancel is proven live on W10C (C2, C3).
/// </summary>
[Collection(nameof(DialogGate))]
public sealed class AutoDismissDialogsTests : IDisposable
{
    private sealed class FakeRunner : IOperatorRunner
    {
        public Dictionary<string, OperatorResult> Responses { get; } = new(StringComparer.Ordinal);

        public Task<OperatorResult> RunAsync(IReadOnlyList<string> arguments, CancellationToken cancellationToken = default) =>
            Task.FromResult(Responses.TryGetValue(string.Join(' ', arguments), out var result) ? result : new OperatorResult(2, "", "Usage"));

        public FakeRunner Ok(string command, string json)
        {
            Responses[command] = new OperatorResult(0, json, "");
            return this;
        }

        public FakeRunner Fail(string command, string error)
        {
            Responses[command] = new OperatorResult(1, "", error);
            return this;
        }
    }

    /// <summary>A stand-in dialog: which result codes Revit accepts, and every code it was offered.</summary>
    private sealed class Dialog(params int[] accepts)
    {
        public List<int> Offered { get; } = [];
        public string? Id { get; init; } = "Dialog_Revit_Test";
        public string? Text { get; init; } = "Revit could not find or read 1 references.";
        public int IdReads { get; private set; }

        public DialogRecord? Show() => DialogGate.Answer(code =>
        {
            Offered.Add(code);
            return accepts.Contains(code);
        }, () =>
        {
            IdReads++;
            return Id;
        }, () => Text);
    }

    public AutoDismissDialogsTests() => DialogGate.Setting = () => true;

    public void Dispose() => DialogGate.Setting = () => false;

    [Fact]
    public void Setting_IsOnOnlyForAStoredTrue()
    {
        foreach (var (text, on) in new[]
                 {
                     ("""{ "autoDismissDialogs": true }""", true), ("""{ "autoDismissDialogs": false }""", false),
                     ("""{ "autoDismissDialogs": "true" }""", false), ("""{ "autoDismissDialogs": 1 }""", false),
                     ("""{ "requireDryRun": true }""", false), ("{}", false), ("[true]", false), ("not json", false),
                 })
            Assert.Equal(on, AutoDismissDialogs.Read("data", _ => text));
        Assert.False(AutoDismissDialogs.Read("data", _ => throw new FileNotFoundException()));
        Assert.False(AutoDismissDialogs.Read("data", _ => throw new UnauthorizedAccessException()));
        Assert.Equal(Path.Combine("data", "settings.json"), ReadPath());

        static string? ReadPath()
        {
            string? path = null;
            AutoDismissDialogs.Read("data", file =>
            {
                path = file;
                return "{}";
            });
            return path;
        }
    }

    [Fact]
    public async Task GetSettings_ReadsAll_AndAnOlderServerReadsOff()
    {
        var client = new OperatorClient(new FakeRunner().Ok("settings get",
            """{ "scriptTimeLimitSeconds": 60, "requireDryRun": false, "autoDismissDialogs": true }"""));
        Assert.Equal(new OperatorSettings(60, false, true), await client.GetSettingsAsync());
        var older = new OperatorClient(new FakeRunner().Ok("settings get", """{ "scriptTimeLimitSeconds": 60, "requireDryRun": true }"""));
        Assert.Equal(new OperatorSettings(60, true, false), await older.GetSettingsAsync());
    }

    [Fact]
    public async Task SetAutoDismissDialogs_SendsOnOrOff_AndReturnsWhatWasStored()
    {
        var runner = new FakeRunner()
            .Ok("settings set-auto-dismiss-dialogs on", """{ "autoDismissDialogs": true }""")
            .Ok("settings set-auto-dismiss-dialogs off", """{ "autoDismissDialogs": false }""");
        var client = new OperatorClient(runner);
        Assert.True(await client.SetAutoDismissDialogsAsync(true));
        Assert.False(await client.SetAutoDismissDialogsAsync(false));

        var failing = new OperatorClient(new FakeRunner().Fail("settings set-auto-dismiss-dialogs on", "EACCES: permission denied\n"));
        Assert.Contains("EACCES", (await Assert.ThrowsAsync<OperatorException>(() => failing.SetAutoDismissDialogsAsync(true))).Message);
        var silent = new OperatorClient(new FakeRunner().Ok("settings set-auto-dismiss-dialogs on", "{}"));
        Assert.Contains("Auto-dismiss", (await Assert.ThrowsAsync<OperatorException>(() => silent.SetAutoDismissDialogsAsync(true))).Message);
    }

    [Fact]
    public void HelpText_IsTheSpecsLine()
    {
        Assert.Equal("While Drive-It runs a script, answer Revit dialogs with OK, or Cancel if OK is not accepted. " +
                     "A dialog neither clears stays open for you.", AutoDismissDialogs.HelpText);
    }

    [Fact]
    public void OutsideARequest_TheDialogIsNotTouched_EvenWithTheSettingOn()
    {
        var dialog = new Dialog(DialogGate.OkResult);
        Assert.False(DialogGate.IsOpen);
        Assert.Null(dialog.Show());
        Assert.Empty(dialog.Offered);
        Assert.Equal(0, dialog.IdReads);

        using (DialogGate.Enter())
        {
        }
        Assert.False(DialogGate.IsOpen, "a closed scope closes the gate");
        Assert.Null(dialog.Show());
        Assert.Empty(dialog.Offered);
    }

    [Fact]
    public void WithTheSettingOff_TheDialogIsNotTouched_InsideARequest()
    {
        DialogGate.Setting = () => false;
        var dialog = new Dialog(DialogGate.OkResult);
        using var scope = DialogGate.Enter();
        Assert.Null(dialog.Show());
        Assert.Empty(dialog.Offered);
        Assert.Equal(0, dialog.IdReads);
        Assert.Null(scope.Dialogs);
    }

    [Fact]
    public void ASettingThatCannotBeRead_IsOff()
    {
        DialogGate.Setting = () => throw new IOException("locked");
        var dialog = new Dialog(DialogGate.OkResult);
        using var scope = DialogGate.Enter();
        Assert.Null(dialog.Show());
        Assert.Empty(dialog.Offered);
    }

    [Fact]
    public void OkFirst_ThenCancel_ElseLeftForTheUser()
    {
        using var scope = DialogGate.Enter();
        var ok = new Dialog(DialogGate.OkResult, DialogGate.CancelResult);
        var cancel = new Dialog(DialogGate.CancelResult) { Id = "TaskDialog_Upgrade", Text = null };
        var neither = new Dialog() { Id = null, Text = "  A message box.  " };

        Assert.Equal(DialogRecord.Ok, ok.Show()!.Answer);
        Assert.Equal([DialogGate.OkResult], ok.Offered);
        Assert.Equal(DialogRecord.Cancel, cancel.Show()!.Answer);
        Assert.Equal([DialogGate.OkResult, DialogGate.CancelResult], cancel.Offered);
        Assert.Equal(DialogRecord.LeftForUser, neither.Show()!.Answer);
        Assert.Equal([DialogGate.OkResult, DialogGate.CancelResult], neither.Offered);
        var refused = DialogGate.Answer(_ => throw new InvalidOperationException("not this dialog"), () => "Dialog_X", () => null);
        Assert.Equal(DialogRecord.LeftForUser, refused!.Answer);

        var dialogs = scope.Dialogs!;
        Assert.Equal(4, dialogs.Count);
        Assert.Equal(("Dialog_Revit_Test", "Revit could not find or read 1 references.", "ok"), (dialogs[0].DialogId, dialogs[0].Message, dialogs[0].Answer));
        Assert.Equal(("TaskDialog_Upgrade", null, "cancel"), (dialogs[1].DialogId, dialogs[1].Message, dialogs[1].Answer));
        Assert.Equal(("", "A message box.", "left_for_user"), (dialogs[2].DialogId, dialogs[2].Message, dialogs[2].Answer));
    }

    [Fact]
    public void TheSetting_IsReadOncePerRequest()
    {
        var reads = 0;
        DialogGate.Setting = () => ++reads > 0;
        using (DialogGate.Enter())
        {
            Assert.Equal(0, reads);
            new Dialog(DialogGate.OkResult).Show();
            new Dialog(DialogGate.OkResult).Show();
            Assert.Equal(1, reads);
        }
        using (DialogGate.Enter())
            new Dialog(DialogGate.OkResult).Show();
        Assert.Equal(2, reads);
    }

    [Fact]
    public void AHoldsRecords_GoToItsList_AndAnInnerScopeTakesItsOwn()
    {
        var hold = new List<DialogRecord>();
        using (var outer = DialogGate.Enter(hold))
        {
            new Dialog(DialogGate.OkResult).Show();
            using (var inner = DialogGate.Enter())
            {
                new Dialog(DialogGate.CancelResult).Show();
                Assert.Equal([DialogRecord.Cancel], inner.Dialogs!.Select(dialog => dialog.Answer));
            }
            Assert.True(DialogGate.IsOpen, "the outer scope stays open");
            new Dialog().Show();
            Assert.Equal([DialogRecord.Ok, DialogRecord.LeftForUser], outer.Dialogs!.Select(dialog => dialog.Answer));
        }
        Assert.Equal(2, hold.Count);
        Assert.False(DialogGate.IsOpen);
    }

    [Fact]
    public void Messages_AreTrimmedAndTruncated()
    {
        Assert.Null(DialogGate.Truncate(null));
        Assert.Null(DialogGate.Truncate("   "));
        Assert.Equal("short", DialogGate.Truncate(" short "));
        var cut = DialogGate.Truncate(new string('x', 2000))!;
        Assert.Equal(DialogGate.MaximumMessageLength, cut.Length);
        Assert.EndsWith("…", cut);
    }

    [Fact]
    public void ARecord_SerializesAsTheReceiptExpects_WithANullMessageKept()
    {
        var options = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
        };
        Assert.Equal("""{"dialogId":"Dialog_X","message":null,"answer":"cancel"}""",
            JsonSerializer.Serialize(new DialogRecord { DialogId = "Dialog_X", Answer = "cancel" }, options));
        Assert.DoesNotContain("dialogs", JsonSerializer.Serialize(new BrokerResponse { Id = "r" }, options));
        Assert.Contains("\"dialogs\":[{", JsonSerializer.Serialize(new BrokerResponse { Id = "r", Dialogs = [new DialogRecord { Answer = "ok" }] }, options));
    }
}
