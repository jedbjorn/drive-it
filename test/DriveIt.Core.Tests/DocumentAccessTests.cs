using Autodesk.Revit.DB;
using DriveIt.Revit.Bridge;
using DriveIt.Revit.Broker;

namespace DriveIt.Core.Tests
{
    public sealed class DocumentAccessTests
    {
        private static string ModelPath(string name) => Path.Combine(Path.GetTempPath(), "DriveIt.Documents", name);

        [Fact]
        public void MixedOpenDocumentsKeepLocalLookupWhenAnotherPathCannotBeProbed()
        {
            var local = new Document(new(), ModelPath("Tower.rvt"));
            var blocked = new Document(new(), ModelPath("blocked.rvt"));
            var open = new[]
            {
                new Document(new(), ModelPath("cloud-cache.rvt"), cloud: true),
                new Document(new(), "Autodesk Docs://project/Tower.rvt"),
                new Document(new(), ""),
                new Document(new(), "relative.rvt"),
                blocked,
                local,
            };
            var probes = new List<string>();
            string? Probe(string path)
            {
                probes.Add(path);
                if (path == blocked.PathName)
                    throw new UnauthorizedAccessException("simulated failure probing the open model");
                return null;
            }

            var paths = open.Select(document => DocumentPath.From(document).ForRead(Probe)).ToArray();
            Assert.Equal(new[] { null, null, null, null, null, local.PathName }, paths);
            Assert.Same(local, open.First(document => DocumentPath.From(document).Matches(local.PathName, Probe)));
            Assert.Contains(blocked.PathName, probes);
            Assert.Contains(local.PathName, probes);
            Assert.DoesNotContain(probes, path => path.Contains(':') && path.Contains("Autodesk Docs"));
            Assert.DoesNotContain(probes, path => Path.GetFileName(path) is "cloud-cache.rvt" or "relative.rvt");
        }

        [Theory]
        [InlineData("Autodesk Docs://project/Tower.rvt")]
        [InlineData("Autodesk Docs:")]
        [InlineData("   RSN://server/Tower.rvt")]
        [InlineData("urn:revit:model")]
        public void NonFileIdentifiersAreRefusedBeforeAnyFilesystemProbe(string identifier)
        {
            string? Probe(string _) => throw new InvalidOperationException("unexpected filesystem probe");
            var path = new DocumentPath(identifier);
            Assert.Null(path.ForRead(Probe));
            Assert.Equal("unsupported_document_path",
                Assert.Throws<RequestRejectedException>(() => WorkspacePolicy.Canonicalize(identifier, "path", Probe)).Code);
            Assert.Equal("unsupported_document_path",
                Assert.Throws<RequestRejectedException>(() => path.ForWrite("delete_document")).Code);
        }

        [Fact]
        public void CloudFlagWinsOverLocalLookingPathAndUnsavedRetainsItsOwnSaveError()
        {
            var cloud = DocumentPath.From(new Document(new(), ModelPath("cache.rvt"), cloud: true));
            Assert.Null(cloud.PathName); // The Revit PathName getter would throw if called on this double.
            Assert.Equal("unsupported_document_path",
                Assert.Throws<RequestRejectedException>(() => cloud.ForWrite("save_document")).Code);
            Assert.Equal("unsupported_document_path",
                Assert.Throws<RequestRejectedException>(() => cloud.RequireFileOperation("save_as_document")).Code);
            Assert.Equal("save_as_required",
                Assert.Throws<RequestRejectedException>(() => new DocumentPath("").ForWrite("save_document")).Code);
        }

        [Fact]
        public void ReadFallbackDoesNotRelaxStrictPolicyOrHideUnexpectedErrors()
        {
            var local = ModelPath("Tower.rvt");
            var path = new DocumentPath(local);
            string? Unavailable(string _) => throw new IOException("unavailable volume");
            Assert.Null(path.ForRead(Unavailable));
            Assert.Throws<IOException>(() => WorkspacePolicy.Canonicalize(local, "operation.path", Unavailable));
            Assert.Throws<InvalidOperationException>(() => path.ForRead(_ => throw new InvalidOperationException()));

            var outside = ModelPath("outside.rvt");
            string? ResolveLink(string component) => component == local ? outside : null;
            Assert.Equal(outside, WorkspacePolicy.Canonicalize(local, "operation.path", ResolveLink));
            Assert.True(path.Matches(outside.ToUpperInvariant(), ResolveLink));
        }

        [Fact]
        public void IdentityFollowsTheOpenInstanceAcrossWrappersAndNeverFallsBackToPathOrTitle()
        {
            var instance = new object();
            var expected = new Document(instance, "Autodesk Docs://project/Tower.rvt");
            var wrapper = new Document(instance, expected.PathName);
            var sameDisplayPath = new Document(new(), expected.PathName);
            var unsaved = new Document(new(), "");
            var linked = new Document(new(), expected.PathName) { IsLinked = true };
            Assert.True(DocumentIdentity.SameDocument(expected, wrapper));
            Assert.False(DocumentIdentity.SameDocument(expected, sameDisplayPath));
            Assert.False(DocumentIdentity.SameDocument(expected, linked));
            Assert.False(DocumentIdentity.SameDocument(unsaved, new Document(new(), "")));
            expected.IsValidObject = false;
            Assert.False(DocumentIdentity.SameDocument(expected, expected));
            Assert.False(DocumentIdentity.SameDocument(expected, wrapper));
            Assert.False(DocumentIdentity.SameDocument(expected, sameDisplayPath));
        }

        [Fact]
        public void RehearsalMatchesOnlyTheRecordedIdForPathlessModels()
        {
            var cloud = new Document(new(), "", cloud: true);
            var rehearsed = new RehearsedDocument { Title = cloud.Title, UniqueId = "cloud-open-instance" };
            Assert.True(RequireDryRunRules.Matches(rehearsed, cloud, "cloud-open-instance"));
            Assert.False(RequireDryRunRules.Matches(rehearsed, cloud, "same-title-or-reopened"));
            Assert.False(RequireDryRunRules.Matches(new() { Title = cloud.Title }, cloud, "cloud-open-instance"));

            var local = new Document(new(), ModelPath("Tower.rvt"));
            Assert.True(RequireDryRunRules.Matches(new() { Title = local.Title, Path = local.PathName }, local, "local"));
        }
    }
}

namespace Autodesk.Revit.DB
{
    // Revit documents that wrappers compare equal only for the same currently open model.
    internal sealed class Document(object instance, string path, bool cloud = false)
    {
        private readonly object identity = instance;
        public bool IsValidObject { get; set; } = true;
        public bool IsLinked { get; init; }
        public bool IsModified { get; init; }
        public bool IsModelInCloud => cloud;
        public string Title => "Tower.rvt";
        public string PathName => cloud ? throw new InvalidOperationException("cloud PathName was read") : path;
        public override bool Equals(object? other) => other is Document document && ReferenceEquals(identity, document.identity);
        public override int GetHashCode() => identity.GetHashCode();

        public void SaveCloudModel() => throw new NotSupportedException();
        public void SaveAsCloudModel(Guid accountId, Guid projectId, string folderId, string modelName) => throw new NotSupportedException();
        public void EnableCloudWorksharing() => throw new NotSupportedException();
    }
}
