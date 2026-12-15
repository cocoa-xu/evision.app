# Lightweight Livebook `.livemd` compatibility shims (only inside playground daemon;
# never pollutes /opt/evision/apps so real Livebook/Kino/Req run with zero conflict).
unless Code.ensure_loaded?(Kino.Image) do
  defmodule Kino.Image do
    defstruct [:content, :format]

    def new(content, format \\ :png) when is_binary(content) do
      %__MODULE__{content: content, format: format}
    end
  end
end

unless Code.ensure_loaded?(Req) do
  defmodule Req do
    def get!(url, opts \\ []) when is_binary(url) do
      case Keyword.get(opts, :into) do
        %File.Stream{path: save_as} ->
          File.mkdir_p!(Path.dirname(save_as))
          base_save = Path.basename(save_as)
          base_url = url |> URI.parse() |> Map.get(:path, "") |> Path.basename()

          cached =
            Enum.find(
              [
                Path.join("/opt/evision/samples", base_save),
                Path.join("/opt/evision/samples", base_url)
              ],
              &File.exists?/1
            )

          cond do
            File.exists?(save_as) ->
              %{status: 200, body: save_as}

            cached != nil ->
              File.cp!(cached, save_as)
              %{status: 200, body: save_as}

            true ->
              case System.cmd("curl", ["-fsSL", url, "-o", save_as], stderr_to_stdout: true) do
                {_, 0} -> %{status: 200, body: save_as}
                {out, code} -> raise "Req.get! failed (curl exit #{code}): #{out}"
              end
          end

        _ ->
          case System.cmd("curl", ["-fsSL", url], stderr_to_stdout: true) do
            {body, 0} -> %{status: 200, body: body}
            {out, code} -> raise "Req.get! failed (curl exit #{code}): #{out}"
          end
      end
    end
  end
end

defmodule EvisionPlayground do
  def main do
    t0 = System.monotonic_time(:millisecond)
    {:ok, _} = Application.ensure_all_started(:evision)
    _ = Evision.Mat.zeros({4, 4, 3}, :u8)
    t1 = System.monotonic_time(:millisecond)

    emit(%{
      type: "ready",
      warmup_ms: t1 - t0,
      otp: to_string(:erlang.system_info(:otp_release)),
      elixir: System.version()
    })

    loop([], initial_env())
  end

  defp initial_env do
    base = Code.env_for_eval(file: "/workspace/notebook.exs", line: 1)

    {_, _, env} =
      Code.eval_quoted_with_env(
        quote do
          import Evision.Web,
            only: [imshow: 1, imshow: 2, imshow: 3, live_camera: 2, live_camera: 3, stop_camera: 0]
        end,
        [],
        base
      )

    env
  end

  defp loop(binding, env) do
    case IO.gets("") do
      :eof ->
        Evision.Web.stop_camera()
        :ok

      {:error, _} ->
        Evision.Web.stop_camera()
        :ok

      line ->
        line = String.trim(line)

        {binding, env} =
          if line == "", do: {binding, env}, else: handle(line, binding, env)

        loop(binding, env)
    end
  end

  defp handle("RESET", _binding, _env) do
    Evision.Web.stop_camera()
    emit(%{type: "reset", ok: true})
    {[], initial_env()}
  end

  defp handle("STOP_CAMERA", binding, env) do
    Evision.Web.stop_camera()
    emit(%{type: "camera_stopped", ok: true})
    {binding, env}
  end

  defp handle(line, binding, env) do
    [req_id, title_b64, b64] =
      case String.split(line, ":", parts: 3) do
        [id, tb, cb] -> [id, tb, cb]
        [id, cb] -> [id, Base.encode64("Preview"), cb]
      end

    default_title = Base.decode64!(title_b64)
    code = Base.decode64!(b64)
    t0 = System.monotonic_time(:millisecond)
    {:ok, io_dev} = StringIO.open("")
    orig_gl = Process.group_leader()
    Process.group_leader(self(), io_dev)
    Process.put(:evision_web_imshow_called, false)

    result =
      try do
        ast = Code.string_to_quoted!(code, file: "/workspace/notebook.exs", line: 1)
        {val, new_binding, new_env} = Code.eval_quoted_with_env(ast, binding, env)
        {:ok, val, new_binding, new_env}
      catch
        kind, reason ->
          {:error, Exception.format(kind, reason, __STACKTRACE__)}
      after
        Process.group_leader(self(), orig_gl)
      end

    {:ok, {_in, stdout}} = StringIO.close(io_dev)
    elapsed_ms = System.monotonic_time(:millisecond) - t0
    already_shown = Process.get(:evision_web_imshow_called, false)

    case result do
      {:ok, val, new_binding, new_env} ->
        {has_img, img_info} =
          cond do
            already_shown ->
              {true, "Displayed via imshow"}

            match?(%Kino.Image{}, val) ->
              Evision.Web.imshow_binary(default_title, val.content, val.format)
              {true, "Kino.Image (#{val.format}, #{byte_size(val.content)} B)"}

            match?(%Evision.Mat{}, val) or match?(%Nx.Tensor{}, val) ->
              try do
                # Skip auto-showing tiny 1D/matrix non-image mats like 3x3 homography or 4x2 SVM training_data
                if displayable_image?(val) do
                  Evision.Web.imshow(default_title, val)

                  info =
                    case val do
                      %Evision.Mat{shape: s, type: t} -> "#{inspect(s)} #{inspect(t)}"
                      %Nx.Tensor{} = tn -> "#{inspect(Nx.shape(tn))} #{inspect(Nx.type(tn))}"
                    end

                  {true, info}
                else
                  {false, ""}
                end
              rescue
                e -> {false, "encode error: #{Exception.message(e)}"}
              end

            true ->
              {false, ""}
          end

        emit(%{
          type: "result",
          id: req_id,
          ok: true,
          elapsed_ms: elapsed_ms,
          stdout: stdout,
          value: inspect(val, limit: 24, printable_limit: 200),
          has_image: has_img,
          image_info: img_info
        })

        {new_binding, new_env}

      {:error, err} ->
        emit(%{
          type: "result",
          id: req_id,
          ok: false,
          elapsed_ms: elapsed_ms,
          stdout: stdout,
          error: err,
          has_image: false
        })

        {binding, env}
    end
  end

  defp displayable_image?(%Evision.Mat{shape: {h, w, c}, type: {:u, 8}})
       when h >= 16 and w >= 16 and c in [1, 3, 4],
       do: true

  defp displayable_image?(%Evision.Mat{shape: {h, w}, type: {:u, 8}})
       when h >= 16 and w >= 16,
       do: true

  defp displayable_image?(%Nx.Tensor{} = t) do
    case {Nx.shape(t), Nx.type(t)} do
      {{h, w, c}, {:u, 8}} when h >= 16 and w >= 16 and c in [1, 3, 4] -> true
      {{h, w}, {:u, 8}} when h >= 16 and w >= 16 -> true
      _ -> false
    end
  end

  defp displayable_image?(_), do: false

  defp emit(map) do
    IO.puts("__EVISION_JSON__" <> encode_json(map))
  end

  defp encode_json(map) when is_map(map) do
    inner =
      map
      |> Enum.map(fn {k, v} -> ~s("#{k}":#{encode_json(v)}) end)
      |> Enum.join(",")

    "{" <> inner <> "}"
  end

  defp encode_json(v) when is_boolean(v), do: if(v, do: "true", else: "false")
  defp encode_json(v) when is_integer(v) or is_float(v), do: to_string(v)

  defp encode_json(v) when is_binary(v) do
    escaped =
      v
      |> String.replace("\\", "\\\\")
      |> String.replace("\"", "\\\"")
      |> String.replace("\n", "\\n")
      |> String.replace("\r", "\\r")
      |> String.replace("\t", "\\t")

    ~s("#{escaped}")
  end

  defp encode_json(nil), do: "null"
  defp encode_json(v), do: encode_json(to_string(v))
end

EvisionPlayground.main()
