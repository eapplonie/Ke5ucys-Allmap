// aprsaudio - the APRS module's sound-card bridge. Node has no audio API of
// its own, so the module spawns this to get raw audio in and out of a
// specific sound card. Plain Windows waveIn/waveOut (winmm.dll) through
// P/Invoke - no packages, nothing installed.
//
//   aprsaudio list
//       -> one JSON line: {"in":[{"id":0,"name":"..."}],"out":[...]}
//   aprsaudio capture "<device name>" <rate>
//       -> raw 16-bit signed little-endian mono PCM on stdout until killed
//   aprsaudio play "<device name>" <rate>
//       <- reads raw 16-bit mono PCM from stdin until EOF, plays it, waits
//          for the sound card to finish, then exits 0
//   aprsaudio volume in|out "<device name>" [0-100]
//       -> the Windows level of that sound card (the slider in Windows'
//          Sound settings), setting it first when a number is given:
//          {"name":"...","volume":N,"muted":false}
//
// "<device name>" is matched against the device list (exact, then
// starts-with, then contains, case-insensitive); "default" or "" uses the
// Windows default device. Device numbers are not used because Windows
// renumbers them whenever a USB sound card is plugged in or removed.
// Errors go to stderr as one line and the exit code is non-zero.
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace AprsAudio
{
    static class Program
    {
        const uint WAVE_MAPPER = 0xFFFFFFFF;
        const uint CALLBACK_EVENT = 0x00050000;
        const uint WHDR_DONE = 0x00000001;
        const ushort WAVE_FORMAT_PCM = 1;

        [StructLayout(LayoutKind.Sequential)]
        struct WAVEFORMATEX
        {
            public ushort wFormatTag; public ushort nChannels; public uint nSamplesPerSec;
            public uint nAvgBytesPerSec; public ushort nBlockAlign; public ushort wBitsPerSample; public ushort cbSize;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct WAVEHDR
        {
            public IntPtr lpData; public uint dwBufferLength; public uint dwBytesRecorded; public IntPtr dwUser;
            public uint dwFlags; public uint dwLoops; public IntPtr lpNext; public IntPtr reserved;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WAVEINCAPS
        {
            public ushort wMid; public ushort wPid; public uint vDriverVersion;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szPname;
            public uint dwFormats; public ushort wChannels; public ushort wReserved1;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WAVEOUTCAPS
        {
            public ushort wMid; public ushort wPid; public uint vDriverVersion;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szPname;
            public uint dwFormats; public ushort wChannels; public ushort wReserved1; public uint dwSupport;
        }

        [DllImport("winmm.dll")] static extern uint waveInGetNumDevs();
        [DllImport("winmm.dll", CharSet = CharSet.Unicode)] static extern int waveInGetDevCapsW(UIntPtr id, ref WAVEINCAPS caps, uint size);
        [DllImport("winmm.dll")] static extern int waveInOpen(out IntPtr h, uint id, ref WAVEFORMATEX fmt, IntPtr cb, IntPtr inst, uint flags);
        [DllImport("winmm.dll")] static extern int waveInPrepareHeader(IntPtr h, IntPtr hdr, uint size);
        [DllImport("winmm.dll")] static extern int waveInUnprepareHeader(IntPtr h, IntPtr hdr, uint size);
        [DllImport("winmm.dll")] static extern int waveInAddBuffer(IntPtr h, IntPtr hdr, uint size);
        [DllImport("winmm.dll")] static extern int waveInStart(IntPtr h);
        [DllImport("winmm.dll")] static extern int waveInReset(IntPtr h);
        [DllImport("winmm.dll")] static extern int waveInClose(IntPtr h);

        [DllImport("winmm.dll")] static extern uint waveOutGetNumDevs();
        [DllImport("winmm.dll", CharSet = CharSet.Unicode)] static extern int waveOutGetDevCapsW(UIntPtr id, ref WAVEOUTCAPS caps, uint size);
        [DllImport("winmm.dll")] static extern int waveOutOpen(out IntPtr h, uint id, ref WAVEFORMATEX fmt, IntPtr cb, IntPtr inst, uint flags);
        [DllImport("winmm.dll")] static extern int waveOutPrepareHeader(IntPtr h, IntPtr hdr, uint size);
        [DllImport("winmm.dll")] static extern int waveOutUnprepareHeader(IntPtr h, IntPtr hdr, uint size);
        [DllImport("winmm.dll")] static extern int waveOutWrite(IntPtr h, IntPtr hdr, uint size);
        [DllImport("winmm.dll")] static extern int waveOutReset(IntPtr h);
        [DllImport("winmm.dll")] static extern int waveOutClose(IntPtr h);

        static readonly uint HDR_SIZE = (uint)Marshal.SizeOf<WAVEHDR>();

        static int Main(string[] args)
        {
            try
            {
                if (args.Length >= 1 && args[0] == "list") { List(); return 0; }
                if (args.Length >= 3 && args[0] == "capture") return Capture(args[1], int.Parse(args[2]));
                if (args.Length >= 3 && args[0] == "play") return Play(args[1], int.Parse(args[2]));
                if (args.Length >= 3 && args[0] == "volume" && (args[1] == "in" || args[1] == "out"))
                    return EndpointLevel.Run(args[1] == "in", args[2], args.Length >= 4 ? (int?)int.Parse(args[3]) : null);
                Console.Error.WriteLine("usage: aprsaudio list | capture <device> <rate> | play <device> <rate> | volume in|out <device> [0-100]");
                return 2;
            }
            catch (Exception e)
            {
                Console.Error.WriteLine(e.Message);
                return 1;
            }
        }

        static List<string> InNames()
        {
            var names = new List<string>();
            uint n = waveInGetNumDevs();
            for (uint i = 0; i < n; i++)
            {
                var caps = new WAVEINCAPS();
                waveInGetDevCapsW((UIntPtr)i, ref caps, (uint)Marshal.SizeOf<WAVEINCAPS>());
                names.Add(caps.szPname ?? "");
            }
            return names;
        }

        static List<string> OutNames()
        {
            var names = new List<string>();
            uint n = waveOutGetNumDevs();
            for (uint i = 0; i < n; i++)
            {
                var caps = new WAVEOUTCAPS();
                waveOutGetDevCapsW((UIntPtr)i, ref caps, (uint)Marshal.SizeOf<WAVEOUTCAPS>());
                names.Add(caps.szPname ?? "");
            }
            return names;
        }

        static string Json(string s)
        {
            var sb = new StringBuilder("\"");
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
            return sb.Append('"').ToString();
        }

        static void List()
        {
            var sb = new StringBuilder("{\"in\":[");
            var ins = InNames();
            for (int i = 0; i < ins.Count; i++) sb.Append(i > 0 ? "," : "").Append("{\"id\":").Append(i).Append(",\"name\":").Append(Json(ins[i])).Append('}');
            sb.Append("],\"out\":[");
            var outs = OutNames();
            for (int i = 0; i < outs.Count; i++) sb.Append(i > 0 ? "," : "").Append("{\"id\":").Append(i).Append(",\"name\":").Append(Json(outs[i])).Append('}');
            sb.Append("]}");
            Console.Out.WriteLine(sb.ToString());
        }

        static uint Resolve(string want, List<string> names, string kind)
        {
            if (string.IsNullOrEmpty(want) || want.Equals("default", StringComparison.OrdinalIgnoreCase)) return WAVE_MAPPER;
            for (int i = 0; i < names.Count; i++) if (names[i].Equals(want, StringComparison.OrdinalIgnoreCase)) return (uint)i;
            for (int i = 0; i < names.Count; i++) if (names[i].StartsWith(want, StringComparison.OrdinalIgnoreCase) || want.StartsWith(names[i], StringComparison.OrdinalIgnoreCase)) return (uint)i;
            for (int i = 0; i < names.Count; i++) if (names[i].IndexOf(want, StringComparison.OrdinalIgnoreCase) >= 0) return (uint)i;
            throw new Exception(kind + " device not found: " + want);
        }

        static WAVEFORMATEX Format(int rate)
        {
            return new WAVEFORMATEX
            {
                wFormatTag = WAVE_FORMAT_PCM, nChannels = 1, nSamplesPerSec = (uint)rate,
                nAvgBytesPerSec = (uint)(rate * 2), nBlockAlign = 2, wBitsPerSample = 16, cbSize = 0
            };
        }

        static int Capture(string device, int rate)
        {
            uint id = Resolve(device, InNames(), "input");
            var fmt = Format(rate);
            var evt = new AutoResetEvent(false);
            int rc = waveInOpen(out IntPtr h, id, ref fmt, evt.SafeWaitHandle.DangerousGetHandle(), IntPtr.Zero, CALLBACK_EVENT);
            if (rc != 0) throw new Exception("waveInOpen failed (" + rc + ") for " + device);

            const int NBUF = 8;
            int bufBytes = rate / 25 * 2; // 40 ms per buffer
            var hdrs = new IntPtr[NBUF];
            for (int i = 0; i < NBUF; i++)
            {
                var hdr = new WAVEHDR { lpData = Marshal.AllocHGlobal(bufBytes), dwBufferLength = (uint)bufBytes };
                hdrs[i] = Marshal.AllocHGlobal((int)HDR_SIZE);
                Marshal.StructureToPtr(hdr, hdrs[i], false);
                waveInPrepareHeader(h, hdrs[i], HDR_SIZE);
                waveInAddBuffer(h, hdrs[i], HDR_SIZE);
            }
            if (waveInStart(h) != 0) throw new Exception("waveInStart failed");

            var stdout = Console.OpenStandardOutput();
            var chunk = new byte[bufBytes];
            int next = 0;
            try
            {
                while (true)
                {
                    evt.WaitOne(200);
                    while (true)
                    {
                        var hdr = Marshal.PtrToStructure<WAVEHDR>(hdrs[next]);
                        if ((hdr.dwFlags & WHDR_DONE) == 0) break;
                        int n = (int)hdr.dwBytesRecorded;
                        if (n > 0)
                        {
                            Marshal.Copy(hdr.lpData, chunk, 0, n);
                            stdout.Write(chunk, 0, n);
                            stdout.Flush();
                        }
                        waveInUnprepareHeader(h, hdrs[next], HDR_SIZE);
                        hdr.dwFlags = 0; hdr.dwBytesRecorded = 0;
                        Marshal.StructureToPtr(hdr, hdrs[next], false);
                        waveInPrepareHeader(h, hdrs[next], HDR_SIZE);
                        waveInAddBuffer(h, hdrs[next], HDR_SIZE);
                        next = (next + 1) % NBUF;
                    }
                }
            }
            catch (IOException)
            {
                // stdout closed: the module stopped listening
            }
            finally
            {
                waveInReset(h);
                for (int i = 0; i < NBUF; i++) waveInUnprepareHeader(h, hdrs[i], HDR_SIZE);
                waveInClose(h);
            }
            return 0;
        }

        static int Play(string device, int rate)
        {
            uint id = Resolve(device, OutNames(), "output");
            var ms = new MemoryStream();
            Console.OpenStandardInput().CopyTo(ms);
            byte[] pcm = ms.ToArray();
            if (pcm.Length < 2) return 0;

            var fmt = Format(rate);
            var evt = new AutoResetEvent(false);
            int rc = waveOutOpen(out IntPtr h, id, ref fmt, evt.SafeWaitHandle.DangerousGetHandle(), IntPtr.Zero, CALLBACK_EVENT);
            if (rc != 0) throw new Exception("waveOutOpen failed (" + rc + ") for " + device);

            IntPtr data = Marshal.AllocHGlobal(pcm.Length);
            Marshal.Copy(pcm, 0, data, pcm.Length);
            var hdr = new WAVEHDR { lpData = data, dwBufferLength = (uint)pcm.Length };
            IntPtr hp = Marshal.AllocHGlobal((int)HDR_SIZE);
            Marshal.StructureToPtr(hdr, hp, false);
            waveOutPrepareHeader(h, hp, HDR_SIZE);
            if (waveOutWrite(h, hp, HDR_SIZE) != 0) throw new Exception("waveOutWrite failed");
            Console.Out.WriteLine("playing");
            Console.Out.Flush();

            // Wait for the driver to mark the buffer done (with a ceiling of
            // the audio length + 3 s so a stuck driver can't hang forever).
            int limitMs = pcm.Length / 2 * 1000 / rate + 3000;
            var start = Environment.TickCount64;
            while (true)
            {
                evt.WaitOne(50);
                var cur = Marshal.PtrToStructure<WAVEHDR>(hp);
                if ((cur.dwFlags & WHDR_DONE) != 0) break;
                if (Environment.TickCount64 - start > limitMs) { waveOutReset(h); break; }
            }
            waveOutUnprepareHeader(h, hp, HDR_SIZE);
            waveOutClose(h);
            Marshal.FreeHGlobal(hp);
            Marshal.FreeHGlobal(data);
            Console.Out.WriteLine("done");
            Console.Out.Flush();
            return 0;
        }

        internal static string JsonStr(string s) { return Json(s); }
    }

    // Windows endpoint level (Core Audio IAudioEndpointVolume) - the same
    // level as the slider in Windows' Sound settings. The device is matched by
    // its full Windows name against the (31-character) winmm name the module
    // uses: exact, then starts-with, then contains.
    static class EndpointLevel
    {
        [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMMDeviceEnumerator
        {
            [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
        }
        [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMMDeviceCollection
        {
            [PreserveSig] int GetCount(out int count);
            [PreserveSig] int Item(int index, out IMMDevice device);
        }
        [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMMDevice
        {
            [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
            [PreserveSig] int OpenPropertyStore(int access, out IPropertyStore store);
        }
        [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IPropertyStore
        {
            [PreserveSig] int GetCount(out int count);
            [PreserveSig] int GetAt(int index, out PropertyKey key);
            [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
        }
        [StructLayout(LayoutKind.Sequential)] struct PropertyKey { public Guid fmtid; public int pid; }
        [StructLayout(LayoutKind.Explicit)] struct PropVariant { [FieldOffset(0)] public short vt; [FieldOffset(8)] public IntPtr ptr; }
        [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IAudioEndpointVolume
        {
            [PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
            [PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
            [PreserveSig] int GetChannelCount(out int count);
            [PreserveSig] int SetMasterVolumeLevel(float levelDb, ref Guid context);
            [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid context);
            [PreserveSig] int GetMasterVolumeLevel(out float levelDb);
            [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
            [PreserveSig] int SetChannelVolumeLevel(int channel, float levelDb, ref Guid context);
            [PreserveSig] int SetChannelVolumeLevelScalar(int channel, float level, ref Guid context);
            [PreserveSig] int GetChannelVolumeLevel(int channel, out float levelDb);
            [PreserveSig] int GetChannelVolumeLevelScalar(int channel, out float level);
            [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
            [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
        }
        [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom { }

        const int DEVICE_STATE_ACTIVE = 1;
        const int CLSCTX_ALL = 23;

        public static int Run(bool input, string want, int? set)
        {
            var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
            Check(en.EnumAudioEndpoints(input ? 1 : 0, DEVICE_STATE_ACTIVE, out IMMDeviceCollection col), "list devices");
            Check(col.GetCount(out int n), "count devices");
            var nameKey = new PropertyKey { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 }; // PKEY_Device_FriendlyName
            var names = new List<string>(); var devs = new List<IMMDevice>();
            for (int i = 0; i < n; i++)
            {
                Check(col.Item(i, out IMMDevice d), "open device");
                Check(d.OpenPropertyStore(0, out IPropertyStore ps), "read device name");
                Check(ps.GetValue(ref nameKey, out PropVariant v), "read device name");
                names.Add(Marshal.PtrToStringUni(v.ptr) ?? ""); devs.Add(d);
            }
            int pick = -1;
            for (int i = 0; i < names.Count && pick < 0; i++) if (names[i].Equals(want, StringComparison.OrdinalIgnoreCase)) pick = i;
            for (int i = 0; i < names.Count && pick < 0; i++) if (names[i].StartsWith(want, StringComparison.OrdinalIgnoreCase)) pick = i;
            for (int i = 0; i < names.Count && pick < 0; i++) if (names[i].IndexOf(want, StringComparison.OrdinalIgnoreCase) >= 0) pick = i;
            if (pick < 0) throw new Exception((input ? "input" : "output") + " device not found: " + want);

            Guid iid = typeof(IAudioEndpointVolume).GUID;
            Check(devs[pick].Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out object o), "open volume control");
            var vol = (IAudioEndpointVolume)o;
            Guid ctx = Guid.Empty;
            if (set.HasValue) Check(vol.SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, set.Value)) / 100f, ref ctx), "set volume");
            Check(vol.GetMasterVolumeLevelScalar(out float level), "read volume");
            Check(vol.GetMute(out bool muted), "read mute");
            Console.Out.WriteLine("{\"name\":" + Program.JsonStr(names[pick]) + ",\"volume\":" + (int)Math.Round(level * 100) + ",\"muted\":" + (muted ? "true" : "false") + "}");
            return 0;
        }

        static void Check(int hr, string what) { if (hr != 0) throw new Exception(what + " failed (0x" + hr.ToString("X8") + ")"); }
    }
}
