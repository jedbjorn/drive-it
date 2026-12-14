using System;
using System.IO;
using System.Reflection;
using Autodesk.Revit.UI;

namespace DesignsOS.Revit;

// The manifest points here for years that shipped on two CLRs. Re-evaluate
// on every start, including after an in-place Revit update or rollback.
public sealed class RuntimeLoader : IExternalApplication
{
    private IExternalApplication? _application;

    public Result OnStartup(UIControlledApplication application)
    {
        var loader = typeof(RuntimeLoader).Assembly;
        var name = loader.GetName().Name!;
        var product = name[..^".Loader".Length];
        var runtime = Environment.Version.Major switch
        {
            8 => "net8",
            10 => "net10",
            _ => throw new PlatformNotSupportedException($"Unsupported Revit runtime {Environment.Version}.")
        };
        var folder = Path.Combine(Path.GetDirectoryName(loader.Location)!, runtime);

        // LoadFrom keeps ribbon command classes in Revit's default context
        // and resolves adjacent dependencies from the selected build.
        // A missing file must fail here, before Revit can bind a different
        // copy that is already loaded in the process.
        LoadExact(Path.Combine(folder, product + ".Core.dll"));
        LoadExact(Path.Combine(folder, product + ".UI.dll"));
        var assembly = LoadExact(Path.Combine(folder, product + ".Revit.dll"));
        var entry = assembly.GetType(product + ".Revit.App", throwOnError: true)!;
        _application = (IExternalApplication)Activator.CreateInstance(entry)!;
        return _application.OnStartup(application);
    }

    private static Assembly LoadExact(string path)
    {
        var assembly = Assembly.LoadFrom(path);
        if (!string.Equals(assembly.Location, path, StringComparison.OrdinalIgnoreCase))
            throw new FileLoadException($"Conflicting add-in already loaded from {assembly.Location}.", path);
        return assembly;
    }

    public Result OnShutdown(UIControlledApplication application) =>
        _application?.OnShutdown(application) ?? Result.Succeeded;
}
