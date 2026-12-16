# Contributing to evision.app

Contributions to tutorials, fixes for typos or unclear explanations, and improvements to the playground are always welcome!

## Quickest Ways to Contribute

### 1. Fix a Typo or Improve an Existing Tutorial

Every tutorial shown in the **Notebooks** window lives in [`public/notebooks/`](public/notebooks/).

1. Click **Edit on GitHub** at the bottom of any tutorial on [evision.app](https://evision.app), or open the file directly in `public/notebooks/`.
2. Edit the Markdown, KaTeX math, or Elixir code blocks right in GitHub's web editor.
3. Submit a pull request!

### 2. Report an Error or Unclear Step

- Click **Report Issue** at the bottom of any tutorial to open a pre-filled issue for that notebook.
- If a code cell returns an error when you click **Run**, click **Report this error** right inside the cell output to pre-fill the notebook path, step number, and error output.

### 3. Add a New `.livemd` Tutorial

You do not need any local build setup to write and test a tutorial!

1. **Draft your `.livemd` file** locally (or right inside Livebook on [evision.app](https://evision.app) and download it from **Files**).
2. **Preview and run every step live**: in the **Notebooks** sidebar on [evision.app](https://evision.app), click **Open Local .livemd** to load your draft directly into the interactive step-by-step runner and verify every cell, math block, and `imshow` output.
3. **Add the file to the repository**:
   - Save your notebook as `public/notebooks/<your_slug>.livemd`.
   - Register it in `NOTEBOOKS` inside [`public/livemd.js`](public/livemd.js):
     ```js
     {
       id: "your_slug",
       section: "Classical CV (.livemd)",
       num: "13",
       shortTitle: "Short Sidebar Title",
       file: "/notebooks/your_slug.livemd",
       lead: "One-sentence summary shown below the notebook title.",
     }
     ```
4. **Open a pull request** (or paste your `.livemd` into the [Suggest or Submit a New Tutorial](https://github.com/cocoa-xu/evision.app/issues/new?template=new-tutorial.yml) issue form if you prefer not to open a PR).

## Tutorial Authoring Tips

- **Use `Evision` directly**: write `Evision.imread(...)`, `Evision.cvtColor(...)`, and `Evision.Constant.cv_...()` directly instead of aliasing `Evision` as `Cv`.
- **Keep steps small and visual**: break pipelines into 2 to 5 focused steps so readers can run one step at a time and inspect intermediate results with `|> imshow("Step Title")`.
- **Preloaded packages**: `Evision` (OpenCV 5.1.0), `Nx`, `Kino`, `Req`, and `Pythonx` (in Livebook) are already preloaded. You may include a standard Livebook `Mix.install([...])` setup cell at the top; the notebook viewer collapses it automatically so the same `.livemd` file works both in the browser stepper and in standalone Livebook.
- **KaTeX math**: inline math uses `$...$` and display equations use `$$...$$`.
- **Built-in sample images** (available offline at `/opt/evision/samples/`):
  - `/opt/evision/samples/dnn_detection_test.jpg`
  - `/opt/evision/samples/warp_perspective.png`
  - `/opt/evision/samples/warp_polar.png`
  - `/opt/evision/samples/pca_test.jpg`
  - `/opt/evision/samples/qr_detector_test.png`
  - `/opt/evision/samples/test-circle-grid.jpg`
  - `/opt/evision/samples/logo.png`
- **External assets**: if your tutorial downloads a model or photo, save it under `/workspace/` (4 GiB OPFS) or `/home/user/` (8 GiB OPFS) and check `unless File.exists?(path)` so re-running the step is instant.
