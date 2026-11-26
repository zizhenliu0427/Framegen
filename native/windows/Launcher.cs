using System;
using System.Diagnostics;
using System.IO;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using System.Threading;

class Launcher {
    static void Forward(Stream source, Stream destination) {
        byte[] buffer = new byte[65536];
        int count;
        while ((count = source.Read(buffer, 0, buffer.Length)) > 0) {
            destination.Write(buffer, 0, count);
            destination.Flush();
        }
    }

    static int Main() {
        try {
            string folder = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            var config = new JavaScriptSerializer().Deserialize<Dictionary<string,string>>(
                File.ReadAllText(Path.Combine(folder, "host-config.json")));
            var info = new ProcessStartInfo(config["python"]) {
                Arguments = "-B -u \"" + config["host"] + "\" \"" + folder + "\"",
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                WorkingDirectory = folder
            };
            using (var child = Process.Start(info)) {
                var input = new Thread(delegate() {
                    try {
                        using (var destination = child.StandardInput.BaseStream) {
                            Forward(Console.OpenStandardInput(), destination);
                        }
                    } catch (IOException) { }
                });
                input.IsBackground = true;
                input.Start();
                Forward(child.StandardOutput.BaseStream, Console.OpenStandardOutput());
                child.WaitForExit();
                return child.ExitCode;
            }
        } catch (Exception error) {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
