using System;
using System.Diagnostics;
using System.IO;
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Win32;
using Windows.Storage.Pickers;

namespace Framegen;

public sealed partial class MainWindow : Window
{
    public MainWindow()
    {
        InitializeComponent();
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(TitleArea);
        AppWindow.Resize(new Windows.Graphics.SizeInt32(850, 570));
    }

    private static string Selected(ComboBox box) => (string)((ComboBoxItem)box.SelectedItem).Tag;

    private void ProviderChanged(object sender, SelectionChangedEventArgs args)
    {
        if (Four is null) return;
        Four.IsEnabled = Selected(Provider) != "winFSR";
        if (!Four.IsEnabled && Factor.SelectedIndex == 2) Factor.SelectedIndex = 0;
    }

    private void Navigate(NavigationView sender, NavigationViewSelectionChangedEventArgs args)
    {
        if (Playback is null || args.SelectedItem is not NavigationViewItem item) return;
        bool edge = (string)item.Tag == "edge";
        Playback.Visibility = edge ? Visibility.Collapsed : Visibility.Visible;
        Browser.Visibility = edge ? Visibility.Visible : Visibility.Collapsed;
        if (!edge) return;
        using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Edge\NativeMessagingHosts\org.framegen.windows");
        bool installed = File.Exists(key?.GetValue("") as string);
        HostStatus.Severity = installed ? InfoBarSeverity.Success : InfoBarSeverity.Warning;
        HostStatus.Title = installed ? "Edge 本机主机已注册" : "需要注册 Edge 本机主机";
    }

    private async void Play(object sender, RoutedEventArgs args)
    {
        PlayButton.IsEnabled = false;
        try
        {
            var picker = new FileOpenPicker();
            WinRT.Interop.InitializeWithWindow.Initialize(picker, WinRT.Interop.WindowNative.GetWindowHandle(this));
            picker.FileTypeFilter.Add("*");
            var file = await picker.PickSingleFileAsync();
            if (file is null) return;
            using var config = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "host-config.json")));
            var directory = Path.GetDirectoryName(config.RootElement.GetProperty("host").GetString())!;
            var shell = new ProcessStartInfo("powershell.exe") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true };
            foreach (string argument in new[] { "-NoProfile", "-NonInteractive", "-File", Path.Combine(directory, "play-mpv.ps1"),
                        "-Video", file.Path, "-Provider", Selected(Provider), "-Factor", Selected(Factor) })
                shell.ArgumentList.Add(argument);
            using var process = Process.Start(shell) ?? throw new IOException("无法启动 mpv");
            StatusMessage.Text = file.Name;
            string errors = await process.StandardError.ReadToEndAsync();
            await process.WaitForExitAsync();
            StatusMessage.Text = process.ExitCode == 0 ? "" : $"播放失败 ({process.ExitCode})\n{errors.Trim()}";
        }
        catch (Exception error) { StatusMessage.Text = error.Message; }
        finally { PlayButton.IsEnabled = true; }
    }
}
