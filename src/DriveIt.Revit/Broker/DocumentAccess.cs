using System.Security;
using Autodesk.Revit.DB;

namespace DriveIt.Revit.Broker;

internal static class DocumentIdentity
{
    // Revit's equality compares open instances, including across managed wrappers.
    // A title, path or cloud model identifier can also describe a different open instance.
    internal static bool SameDocument(Document left, Document right) =>
        left.IsValidObject && right.IsValidObject && left.Equals(right);
}

internal readonly record struct DocumentPath(string? PathName, bool IsModelInCloud = false)
{
    internal static DocumentPath From(Document document) =>
        document.IsModelInCloud ? new(null, IsModelInCloud: true) : new(document.PathName);

    private bool IsNonFile => IsModelInCloud || WorkspacePolicy.IsNonFilePath(PathName);
    internal bool IsUnsaved => !IsNonFile && string.IsNullOrWhiteSpace(PathName);

    internal string? ForRead(Func<string, string?>? resolveLink = null)
    {
        if (IsNonFile || IsUnsaved || !Path.IsPathFullyQualified(PathName!))
            return null;

        try
        {
            return WorkspacePolicy.Canonicalize(PathName, "document.path", resolveLink);
        }
        catch (Exception exception) when (exception is RequestRejectedException or IOException
            or ArgumentException or NotSupportedException or UnauthorizedAccessException or SecurityException)
        {
            // The optional path is unavailable. Revit can still address the open instance.
            return null;
        }
    }

    internal bool Matches(string canonicalPath, Func<string, string?>? resolveLink = null) =>
        string.Equals(ForRead(resolveLink), canonicalPath, StringComparison.OrdinalIgnoreCase);

    internal void RequireFileOperation(string operation)
    {
        if (IsNonFile)
            throw new RequestRejectedException("unsupported_document_path",
                $"{operation} is unavailable for this non-filesystem document. Use its uniqueId to target the open document, and manage its storage in Revit.");
    }

    internal string ForWrite(string operation)
    {
        RequireFileOperation(operation);
        if (IsUnsaved)
            throw operation == "save_document"
                ? new RequestRejectedException("save_as_required", "An unsaved document requires save_as_document with destinationPath.")
                : new RequestRejectedException("saved_file_required", "delete_document requires a saved document.");
        if (!Path.IsPathFullyQualified(PathName!))
            throw new RequestRejectedException("invalid_path", "The document does not have a fully qualified filesystem path.");
        return WorkspacePolicy.Canonicalize(PathName, "document.path");
    }
}
