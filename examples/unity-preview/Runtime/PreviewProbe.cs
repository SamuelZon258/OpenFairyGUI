// FairyGUI-unity 8cc8f214cca79685532eef13372d0a4f74acdf08. One fresh, isolated player per point.
using System;
using System.Collections;
using System.Collections.Generic;
using FairyGUI;
using UnityEngine;

namespace OpenFairyGUI.Examples
{
    public static class PreviewProbe
    {
        // The paired host injects an empty, pixel-aligned mount and the verified job's bytes.
        // Resolve only the manifest's textures. No Resources fallback, scene search or project scripts.
        public interface IHost
        {
            Stage Stage { get; }
            GComponent Mount { get; }
            byte[] Shared { get; }
            byte[] Main { get; }
            UIPackage.LoadResource Load { get; }
            // Drive a real mouse down/up through the player, in top-left stage coordinates.
            IEnumerator Click(Vector2 point);
            void Record(Sample log, byte[] png, byte[] emptyStage);
        }

        public sealed class Sample
        {
            public string CaptureId, Digest, ManifestDigest, Page, Title, Runtime;
            public int Frame, Width, Height, Count;
            public Vector2 Offset, Click;
            public string Receiver;
            public Node Panel, Background, TitleText, Icon, Button, Label, Mark;
        }

        public sealed class Node
        {
            public string Id, Name, Text;
            public bool Visible, Touchable, Grayed, Masked;
            public int Order;
            public float Alpha;
            public Vector2[] Quad;
            public readonly List<Vector2[]> Clips = new List<Vector2[]>();
            public Vector2 Allocation, Measured;
            public AutoSizeType Sizing;
        }

        static Vector2[] Corners(DisplayObject display, Rect bounds)
        {
            return new[] {
                display.LocalToGlobal(bounds.min),
                display.LocalToGlobal(new Vector2(bounds.xMax, bounds.yMin)),
                display.LocalToGlobal(bounds.max),
                display.LocalToGlobal(new Vector2(bounds.xMin, bounds.yMax))
            };
        }

        static Node Measure(GObject item)
        {
            DisplayObject display = item.displayObject;
            var node = new Node {
                Id = item.id, Name = item.name, Alpha = item.alpha,
                Touchable = item.touchable, Grayed = item.grayed,
                Visible = item.visible && item.onStage && display.visible,
                Order = display.parent == null ? -1 : display.parent.GetChildIndex(display),
                Allocation = new Vector2(item.width, item.height),
                Quad = Corners(display, new Rect(0, 0, item.width, item.height))
            };
            for (Container p = display.parent; p != null; p = p.parent)
            {
                node.Visible &= p.visible;
                node.Masked |= p.mask != null;
                if (p.clipRect.HasValue) node.Clips.Add(Corners(p, p.clipRect.Value));
            }
            if (item is GTextField text)
            {
                node.Text = text.text;
                node.Measured = new Vector2(text.textWidth, text.textHeight);
                node.Sizing = text.autoSize;
            }
            return node;
        }

        static byte[] Pixels()
        {
            if (RenderTexture.active != null) throw new InvalidOperationException("Expected player framebuffer");
            var image = new Texture2D(Screen.width, Screen.height, TextureFormat.RGBA32, false);
            try
            {
                image.ReadPixels(new Rect(0, 0, image.width, image.height), 0, 0, false);
                image.Apply(false);
                return image.EncodeToPNG();
            }
            finally { UnityEngine.Object.Destroy(image); }
        }

        public static IEnumerator Capture(IHost host, string captureId, string digest, string manifestDigest,
            string page, int frame, int width, int height)
        {
            Stage stage = host.Stage;
            GComponent mount = host.Mount;
            if (mount.displayObject.stage != stage || mount.numChildren != 0 || Screen.width != width || Screen.height != height
                || stage.width != width || stage.height != height || !string.IsNullOrEmpty(UIPackage.branch)
                || UIPackage.GetById("pkgshare") != null || UIPackage.GetById("pkgdemo1") != null
                || UIPackage.GetByName("Shared") != null || UIPackage.GetByName("Main") != null
                || (frame != 0 && frame != 6 && frame != 12))
                throw new InvalidOperationException("Unpaired environment or sample");
            int index = page == "Locked" ? 0 : page == "Claimable" ? 1 : page == "Claimed" ? 2 : -1;
            if (index < 0) throw new ArgumentException("Unknown page");
            UIPackage shared = null, main = null;
            GComponent panel = null;
            try
            {
                shared = UIPackage.AddPackage(host.Shared, "Shared", host.Load);
                main = UIPackage.AddPackage(host.Main, "Main", host.Load);
                if (shared.id != "pkgshare" || shared.name != "Shared" || main.id != "pkgdemo1" || main.name != "Main")
                    throw new InvalidOperationException("Unexpected package identity");
                panel = (GComponent)main.CreateObject("RewardPanel");
                // The verified candidate gate checks controller actions, Gear settings and the two intro tracks.
                // GetGear().tweenConfig would allocate a new active config; never use it for inspection.
                if (panel.GetType() != typeof(GComponent) || panel.Transitions.Count != 1
                    || panel.Controllers.Count != 1 || panel.numChildren != 5 || panel.scrollPane != null)
                    throw new InvalidOperationException("Unexpected panel clock or binding");
                var background = (GGraph)panel.GetChildAt(0);
                var title = (GTextField)panel.GetChildAt(1);
                var icon = (GImage)panel.GetChildAt(2);
                var button = (GButton)panel.GetChildAt(3);
                var mark = (GTextField)panel.GetChildAt(4);
                if (button.GetType() != typeof(GButton) || button.Transitions.Count != 0
                    || button.Controllers.Count != 0 || button.numChildren != 2 || button.scrollPane != null
                    || button.GetChildAt(0).GetType() != typeof(GGraph) || button.GetChildAt(0).id != "button-bg"
                    || button.GetChildAt(1).GetType() != typeof(GTextField)
                    || background.GetType() != typeof(GGraph) || title.GetType() != typeof(GTextField)
                    || icon.GetType() != typeof(GImage) || mark.GetType() != typeof(GTextField))
                    throw new InvalidOperationException("Unexpected nested clock or binding");
                GTextField label = button.GetTextField();
                Controller state = panel.GetControllerAt(0);
                Transition intro = panel.GetTransitionAt(0);
                if (panel.packageItem.id != "reward01" || intro.playing || background.id != "panel-bg"
                    || title.id != "reward-title" || icon.id != "reward-icon" || button.id != "claim-button"
                    || label.id != "button-title" || mark.id != "claimed-mark" || state.name != "rewardState"
                    || state.pageCount != 3 || state.GetPageName(index) != page || intro.name != "intro"
                    || Mathf.Abs(intro.totalDuration - 0.4f) > 0.00001f)
                    throw new InvalidOperationException("Unexpected reward binding");
                intro.SetAutoPlay(false, 1, 0);
                state.selectedIndex = index;
                Vector2 origin = new Vector2((width - panel.width) / 2, (height - panel.height) / 2);
                panel.SetXY(origin.x, origin.y);
                yield return new WaitForEndOfFrame();
                byte[] blank = Pixels();
                mount.AddChild(panel);
                intro.Play(1, 0, frame == 12 ? intro.totalDuration : frame / 30f, -1, null);
                intro.SetPaused(true);
                yield return new WaitForEndOfFrame();
                if (state.selectedIndex != index || state.selectedPage != page || !panel.onStage)
                    throw new InvalidOperationException("Panel or controller changed");
                var sample = new Sample {
                    CaptureId = captureId, Digest = digest, ManifestDigest = manifestDigest,
                    Runtime = Application.unityVersion, Width = Screen.width, Height = Screen.height,
                    Frame = frame, Page = state.selectedPage, Title = button.title,
                    Offset = new Vector2(panel.x, panel.y) - origin,
                    Panel = Measure(panel), Background = Measure(background), TitleText = Measure(title),
                    Icon = Measure(icon), Button = Measure(button), Label = Measure(label), Mark = Measure(mark)
                };
                byte[] png = Pixels();
                Vector2 point = (sample.Button.Quad[0] + sample.Button.Quad[2]) / 2;
                EventCallback0 received = () => sample.Count++;
                EventCallback1 observe = context => {
                    if (sample.Receiver != null || context.inputEvent == null || context.inputEvent.button != 0)
                        throw new InvalidOperationException("Ambiguous input");
                    sample.Click = context.inputEvent.position;
                    sample.Receiver = "stage";
                    for (var p = context.initiator as DisplayObject; p != null; p = p.parent)
                        if (p.gOwner != null && p.gOwner.parent == panel) { sample.Receiver = p.gOwner.name; break; }
                };
                stage.onClick.AddCapture(observe);
                button.onClick.Add(received);
                try { yield return host.Click(point); }
                finally { button.onClick.Remove(received); stage.onClick.RemoveCapture(observe); }
                if (sample.Receiver == null || Vector2.Distance(sample.Click, point) > 1 || state.selectedPage != page)
                    throw new InvalidOperationException("Missing or misplaced input");
                // The host must independently confirm input provenance, loaded hashes, font and material coverage.
                host.Record(sample, png, blank);
            }
            finally
            {
                if (panel != null) { panel.RemoveFromParent(); panel.Dispose(); }
                if (main != null) UIPackage.RemovePackage(main.id);
                if (shared != null) UIPackage.RemovePackage(shared.id);
            }
        }
    }
}
