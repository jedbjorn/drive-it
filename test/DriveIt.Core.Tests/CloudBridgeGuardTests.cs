using Autodesk.Revit.DB;
using DriveIt.Revit.Bridge;

namespace DriveIt.Core.Tests
{
    public sealed class CloudBridgeGuardTests
    {
        [Theory]
        [InlineData("SaveCloudModel", "save the cloud model")]
        [InlineData("SaveAsCloudModel", "save the model to the cloud")]
        [InlineData("EnableCloudWorksharing", "enable cloud worksharing")]
        public void CloudOperationsUseTheInvocationGuardsAndDevCommitPoint(string member, string userAction)
        {
            var document = new Document(new(), "", cloud: true);
            var type = document.GetType();

            var standard = Assert.Throws<BridgeException>(() => Check(dryRun: false, requireDryRun: false, isDev: false));
            Assert.Equal("member_not_allowed", standard.Code);
            Assert.Contains($"Ask the user to {userAction} in Revit.", standard.Message);

            foreach (var isDev in new[] { false, true })
            {
                var dryRun = Assert.Throws<BridgeException>(() => Check(dryRun: true, requireDryRun: false, isDev));
                Assert.Equal("not_allowed_in_dry_run", dryRun.Code);
                var required = Assert.Throws<BridgeException>(() => Check(dryRun: false, requireDryRun: true, isDev));
                Assert.Equal(RequireDryRunRules.NotAllowed, required.Code);
            }

            Check(dryRun: false, requireDryRun: false, isDev: true);
            // InvokeMethod uses this decision to require the target and close its group before reflection.
            Assert.True(Guardrails.IsCommitPoint(type, member));
            Assert.False(Guardrails.IsCommitPoint(typeof(View), member));

            void Check(bool dryRun, bool requireDryRun, bool isDev) =>
                Guardrails.RequireCallable(type, member, document, dryRun, requireDryRun, isDev);
        }
    }
}

// Signature-only doubles for the other Revit types referenced by Guardrails.
namespace Autodesk.Revit.ApplicationServices
{
    internal sealed class Application;
}

namespace Autodesk.Revit.DB
{
    internal class View;
    internal sealed class PrintManager;
    internal enum FamilySource { Family, Project }
    internal enum DuplicateTypeAction { UseDestinationTypes, Abort }
    internal sealed class DuplicateTypeNamesHandlerArgs;

    internal interface IFamilyLoadOptions
    {
        bool OnFamilyFound(bool familyInUse, out bool overwriteParameterValues);
        bool OnSharedFamilyFound(Family sharedFamily, bool familyInUse, out FamilySource source, out bool overwriteParameterValues);
    }

    internal sealed class Family;
    internal interface IDuplicateTypeNamesHandler
    {
        DuplicateTypeAction OnDuplicateTypeNamesFound(DuplicateTypeNamesHandlerArgs args);
    }

    internal sealed class CopyPasteOptions
    {
        public void SetDuplicateTypeNamesHandler(IDuplicateTypeNamesHandler handler) => throw new NotSupportedException();
    }
}

namespace DriveIt.Revit.Bridge
{
    internal static class BridgeCalls
    {
        internal static string TypeName(Type type) => type.FullName ?? type.Name;
    }
}
