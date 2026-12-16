using System.Text.RegularExpressions;
using DriveIt.Core.Mode;

namespace DriveIt.Revit.Broker;

public static class WorkspacePolicy
{
    // At least two characters before the colon distinguish a model scheme from a Windows drive.
    // Revit display paths can contain spaces (Autodesk Docs), or just the scheme and colon.
    private static readonly Regex ModelScheme = new(@"^\s*[a-z][a-z0-9+. -]+:", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    internal static bool IsNonFilePath(string? path) => path is not null && ModelScheme.IsMatch(path);

    /// <summary>
    /// An outside-root path needs a person's decision (policy_required) in standard; in Dev Mode (spec #10) every path
    /// is allowed and the check is skipped.
    /// </summary>
    public static bool DecisionRequired => !InstallMode.IsDev;

    public static string CanonicalRoot(string? path)
    {
        var root = Canonicalize(path, "workspaceRoot");
        if (!Directory.Exists(root))
            throw new RequestRejectedException("workspace_root_not_found", $"The workspace root does not exist: {root}");
        return root;
    }

    public static string Canonicalize(string? path, string field) => Canonicalize(path, field, null);

    internal static string Canonicalize(string? path, string field, Func<string, string?>? resolveLink)
    {
        if (string.IsNullOrWhiteSpace(path))
            throw new RequestRejectedException("invalid_path", $"{field} is required.");
        if (IsNonFilePath(path))
            throw new RequestRejectedException("unsupported_document_path",
                $"{field} requires a filesystem path. Use the broker uniqueId to select an already-open model.");

        string fullPath;
        try
        {
            fullPath = Path.GetFullPath(path);
        }
        catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException)
        {
            throw new RequestRejectedException("invalid_path", $"{field} is not a valid full path: {exception.Message}");
        }

        var root = Path.GetPathRoot(fullPath);
        if (string.IsNullOrEmpty(root))
            throw new RequestRejectedException("invalid_path", $"{field} must be an absolute path.");

        var current = root;
        var parts = fullPath[root.Length..].Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar,
            StringSplitOptions.RemoveEmptyEntries);
        resolveLink ??= ResolveLink;
        foreach (var part in parts)
        {
            current = Path.Combine(current, part);
            var target = resolveLink(current);
            if (target is not null)
                current = Path.GetFullPath(target);
        }

        return Path.TrimEndingDirectorySeparator(current);
    }

    public static bool IsInside(string root, string path)
    {
        if (string.Equals(root, path, StringComparison.OrdinalIgnoreCase))
            return true;
        var prefix = root + Path.DirectorySeparatorChar;
        return path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsCovered(OutsideRootApproval? approval, string operation, string path)
    {
        if (approval is null || string.IsNullOrWhiteSpace(approval.DecisionId) || approval.Grants is null)
            return false;

        foreach (var grant in approval.Grants)
        {
            if (grant is null || grant.Paths is null ||
                !string.Equals(grant.Operation, operation, StringComparison.Ordinal))
                continue;
            foreach (var grantedPath in grant.Paths)
            {
                try
                {
                    if (string.Equals(Canonicalize(grantedPath, "outsideRootApproval.grants.paths"), path,
                            StringComparison.OrdinalIgnoreCase))
                        return true;
                }
                catch (RequestRejectedException)
                {
                }
            }
        }
        return false;
    }

    private static string? ResolveLink(string path)
    {
        FileAttributes attributes;
        try
        {
            attributes = File.GetAttributes(path);
        }
        catch (Exception exception) when (exception is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }

        if ((attributes & FileAttributes.ReparsePoint) == 0)
            return null;
        FileSystemInfo info = (attributes & FileAttributes.Directory) != 0
            ? new DirectoryInfo(path)
            : new FileInfo(path);
        return info.ResolveLinkTarget(true)?.FullName;
    }
}
