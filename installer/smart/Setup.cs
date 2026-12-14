// Built with the Windows inbox .NET Framework compiler. A machine that
// only has Revit's .NET 8 or only .NET 10 can run the exact same setup.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

internal static class Setup
{
    [STAThread]
    private static int Main(string[] args)
    {
        bool quiet = false;
        foreach (string arg in args)
        {
            switch (arg.ToLowerInvariant())
            {
                case "/qn":
                case "/quiet": quiet = true; break;
                case "/norestart": break;
                default: return 1639;
            }
        }

        string directory = Path.Combine(Path.GetTempPath(), "DesignsOS-" + Guid.NewGuid().ToString("N"));
        string path = Path.Combine(directory, "Setup.msi");
        try
        {
            Directory.CreateDirectory(directory);
            using (Stream resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("Setup.msi"))
            using (var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                resource.CopyTo(file);

            var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "msiexec.exe"),
                "/i \"" + path + "\" /norestart" + (quiet ? " /qn" : ""));
            start.UseShellExecute = false;
            using (var child = Process.Start(start))
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception ex)
        {
            if (!quiet) MessageBox.Show(ex.Message, "Setup failed", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1603;
        }
        finally
        {
            try { File.Delete(path); Directory.Delete(directory); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
}
