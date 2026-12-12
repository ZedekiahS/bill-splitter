# Read the base64 image on stdin. The receipt never leaves memory.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]96 + '1'
} | Select-Object -First 1
function Await-Result($operation, [type]$resultType) {
    $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $task.GetAwaiter().GetResult()
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('en-US'))
if (-not $engine) { exit 20 }
try {
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $memory = [IO.MemoryStream]::new($bytes, $false)
    $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
    $decoder = Await-Result ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $max = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
    if ($decoder.PixelWidth -gt $max -or $decoder.PixelHeight -gt $max -or
        [long]$decoder.PixelWidth * $decoder.PixelHeight -gt 20000000) { exit 21 }
    $bitmap = Await-Result ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
        [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore)) ([Windows.Graphics.Imaging.SoftwareBitmap])
} catch { exit 21 }
try {
    $result = Await-Result ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    # Only inspect amounts whose first character can be confused with a pound sign.
    # Use the same decoded pixels as OCR. Bound both sampling work and JSON size.
    $pixels = $null
    $remaining = 64
    $words = @(foreach ($line in $result.Lines) {
        foreach ($word in $line.Words) {
            $rect = $word.BoundingRect
            $item = [ordered]@{ text=$word.Text; x=$rect.X; y=$rect.Y; h=$rect.Height }
            if ($remaining -gt 0 -and $rect.Height -ge 12 -and $rect.Width -ge $rect.Height -and
                $word.Text -match '^[2E\u20AC]\d[\d,]*\.[0-9O]{2}$') {
                $remaining--
                if ($null -eq $pixels) {
                    $pixels = [byte[]]::new(4 * $bitmap.PixelWidth * $bitmap.PixelHeight)
                    $bitmap.CopyToBuffer([System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($pixels))
                }
                $side = [Math]::Min(48, [int]$rect.Height)
                $sample = [byte[]]::new($side * $side)
                $step = $rect.Height / $side
                for ($y = 0; $y -lt $side; $y++) {
                    $row = [int][Math]::Floor($rect.Y + $y * $step) * $bitmap.PixelWidth
                    for ($x = 0; $x -lt $side; $x++) {
                        $col = [int][Math]::Floor($rect.X + $x * $step)
                        $sample[$y * $side + $x] = $pixels[4 * ($row + $col) + 1]
                    }
                }
                $item.prefix = [Convert]::ToBase64String($sample)
            }
            [pscustomobject]$item
        }
    })
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    [Console]::Write((ConvertTo-Json -InputObject $words -Depth 3 -Compress))
} finally { $bitmap.Dispose(); $stream.Dispose(); $memory.Dispose() }
