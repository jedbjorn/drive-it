namespace DriveIt.Revit.Bridge;

/// <summary>A bridge call the script made wrongly or Revit refused; the script receives RevitError with it.</summary>
public sealed class BridgeException(string code, string message, Exception? cause = null) : Exception(message, cause)
{
    public string Code { get; } = code;
}
