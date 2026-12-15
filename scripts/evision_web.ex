defmodule Evision.Web do
  @moduledoc """
  Browser desktop bridge for displaying Evision.Mat / Nx.Tensor images and
  live V4L2 (/dev/video0) camera pipelines on the evision.app web desktop.
  """

  @live_agent_name :evision_web_live_camera

  @doc """
  Display an `%Evision.Mat{}` or `%Nx.Tensor{}` in a desktop image window.
  Supports both OpenCV argument order `imshow("Title", img)` and Elixir
  pipeline order `img |> imshow("Title")`, plus optional `format: :jpg | :png`.
  """
  def imshow(image), do: imshow("Preview", image, [])

  def imshow(%Evision.Mat{} = mat, title) when is_binary(title),
    do: imshow(title, mat, [])

  def imshow(%Nx.Tensor{} = tensor, title) when is_binary(title),
    do: imshow(title, tensor, [])

  def imshow(title, %Evision.Mat{} = mat) when is_binary(title),
    do: imshow(title, mat, [])

  def imshow(title, %Nx.Tensor{} = tensor) when is_binary(title),
    do: imshow(title, tensor, [])

  def imshow(%Evision.Mat{} = mat, title, opts) when is_binary(title) and is_list(opts),
    do: imshow(title, mat, opts)

  def imshow(%Nx.Tensor{} = tensor, title, opts) when is_binary(title) and is_list(opts),
    do: imshow(title, tensor, opts)

  def imshow(title, %Nx.Tensor{} = tensor, opts) when is_binary(title) and is_list(opts) do
    mat = Evision.Mat.from_nx_2d(Nx.as_type(tensor, :u8))
    imshow(title, mat, opts)
    tensor
  end

  def imshow(title, %Evision.Mat{} = mat, opts) when is_binary(title) and is_list(opts) do
    fmt = Keyword.get(opts, :format, :png)
    reuse_name = Keyword.get(opts, :shm_name)
    fps_tag = Keyword.get(opts, :fps)

    {ext, bytes} =
      case fmt do
        :jpg ->
          q = Keyword.get(opts, :quality, 82)
          {".jpg", Evision.imencode(".jpg", mat, params: [Evision.Constant.cv_IMWRITE_JPEG_QUALITY(), q])}

        _ ->
          {".png", Evision.imencode(".png", mat)}
      end

    name = reuse_name || "imshow_#{System.unique_integer([:positive, :monotonic])}#{ext}"
    path = Path.join("/dev/shm", name)
    File.write!(path, bytes)

    if File.exists?("/run/kw/bin/kw-imshow") do
      extra_type =
        if fps_tag do
          "#{inspect(mat.type)}, #{fps_tag} fps"
        else
          inspect(mat.type)
        end

      System.cmd("/run/kw/bin/kw-imshow", [
        title,
        name,
        inspect(mat.shape),
        extra_type,
        Integer.to_string(byte_size(bytes))
      ])
    end

    Process.put(:evision_web_imshow_called, true)
    mat
  end

  @doc """
  Display raw encoded PNG/JPEG image bytes in a desktop `imshow` window.
  Used by the `Kino.Image` compatibility shim for `.livemd` notebooks.
  """
  def imshow_binary(title, bytes, format \\ :png) when is_binary(title) and is_binary(bytes) do
    ext = if format in [:jpeg, :jpg, ".jpg", ".jpeg"], do: ".jpg", else: ".png"
    name = "imshow_#{System.unique_integer([:positive, :monotonic])}#{ext}"
    File.write!(Path.join("/dev/shm", name), bytes)

    if File.exists?("/run/kw/bin/kw-imshow") do
      System.cmd("/run/kw/bin/kw-imshow", [
        title,
        name,
        "",
        to_string(format),
        Integer.to_string(byte_size(bytes))
      ])
    end

    Process.put(:evision_web_imshow_called, true)
    :ok
  end

  @doc """
  Stop any currently running `live_camera` loop and release `/dev/video0`.
  """
  def stop_camera do
    case Process.whereis(@live_agent_name) do
      nil ->
        :ok

      pid ->
        ref = Process.monitor(pid)
        send(pid, :stop)

        receive do
          {:DOWN, ^ref, :process, ^pid, _} -> :ok
        after
          1500 ->
            Process.exit(pid, :kill)
            :ok
        end
    end
  end

  @doc """
  Stream frames live from Linux V4L2 `/dev/video0` through `filter_fn`,
  rendering every processed frame to a floating desktop `imshow` window!

      live_camera("Cyberpunk Neon", fn frame ->
        gray = Evision.cvtColor(frame, Evision.Constant.cv_COLOR_BGR2GRAY())
        Evision.canny(gray, 50, 140)
      end)
  """
  def live_camera(title, filter_fn)
      when is_binary(title) and (is_function(filter_fn, 1) or is_function(filter_fn, 2)),
      do: live_camera(title, [], filter_fn)

  def live_camera(title, opts, filter_fn)
      when is_binary(title) and is_list(opts) and
             (is_function(filter_fn, 1) or is_function(filter_fn, 2)) do
    stop_camera()

    device = Keyword.get(opts, :device, 0)
    width = Keyword.get(opts, :width, 480)
    height = Keyword.get(opts, :height, 360)
    max_frames = Keyword.get(opts, :max_frames, :infinity)
    quality = Keyword.get(opts, :quality, 80)
    init_state = Keyword.get(opts, :state, nil)

    parent = self()
    ready_ref = make_ref()

    pid =
      spawn(fn ->
        Process.register(self(), @live_agent_name)
        cap = Evision.VideoCapture.videoCapture(device)

        if not Evision.VideoCapture.isOpened(cap) do
          send(parent, {ready_ref, {:error, "Could not open /dev/video#{device}"}})
        else
          Evision.VideoCapture.set(cap, Evision.Constant.cv_CAP_PROP_FRAME_WIDTH(), width)
          Evision.VideoCapture.set(cap, Evision.Constant.cv_CAP_PROP_FRAME_HEIGHT(), height)
          send(parent, {ready_ref, :ok})
          shm_name = "live_cam_frame.jpg"
          t_start = System.monotonic_time(:millisecond)

          try do
            camera_loop(cap, title, filter_fn, init_state, shm_name, quality, max_frames, 0, t_start, 0.0)
          after
            Evision.VideoCapture.release(cap)
          end
        end
      end)

    receive do
      {^ready_ref, :ok} ->
        Process.put(:evision_web_imshow_called, true)
        {:live_camera, title, pid}

      {^ready_ref, {:error, msg}} ->
        raise RuntimeError, msg
    after
      5000 ->
        Process.exit(pid, :kill)
        raise RuntimeError, "Timed out opening /dev/video#{device}"
    end
  end

  defp camera_loop(_cap, _title, _fn, _state, _shm, _q, max_f, count, _t0, _fps)
       when is_integer(max_f) and count >= max_f,
       do: :ok

  defp camera_loop(cap, title, filter_fn, state, shm_name, quality, max_f, count, t_win, fps) do
    receive do
      :stop -> :ok
    after
      0 ->
        case Evision.VideoCapture.read(cap) do
          %Evision.Mat{} = frame ->
            {out, next_state} =
              try do
                res =
                  if is_function(filter_fn, 2) do
                    filter_fn.(frame, state)
                  else
                    {filter_fn.(frame), state}
                  end

                case res do
                  {%Evision.Mat{} = m, st} -> {m, st}
                  {%Nx.Tensor{} = t, st} -> {Evision.Mat.from_nx_2d(Nx.as_type(t, :u8)), st}
                  %Evision.Mat{} = m -> {m, state}
                  %Nx.Tensor{} = t -> {Evision.Mat.from_nx_2d(Nx.as_type(t, :u8)), state}
                  _ -> {frame, state}
                end
              rescue
                e ->
                  IO.puts(:stderr, "[live_camera filter error] #{Exception.message(e)}")
                  {frame, state}
              end

            now = System.monotonic_time(:millisecond)
            dt = max(1, now - t_win)
            inst_fps = 1000.0 / dt
            smooth_fps = if count == 0, do: inst_fps, else: fps * 0.8 + inst_fps * 0.2
            fps_str = :erlang.float_to_binary(smooth_fps, decimals: 1)

            imshow(title, out, format: :jpg, quality: quality, shm_name: shm_name, fps: fps_str)
            camera_loop(cap, title, filter_fn, next_state, shm_name, quality, max_f, count + 1, now, smooth_fps)

          _ ->
            Process.sleep(30)
            camera_loop(cap, title, filter_fn, state, shm_name, quality, max_f, count, t_win, fps)
        end
    end
  end
end
