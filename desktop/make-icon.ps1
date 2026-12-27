# Static rendering of the existing .brand .mark in client/src/styles/app.css: ring, core and orbiting dot.
Add-Type -AssemblyName System.Drawing
$outputFolder = Join-Path $PSScriptRoot 'assets'
[System.IO.Directory]::CreateDirectory($outputFolder) | Out-Null
$bitmap = New-Object System.Drawing.Bitmap 256,256
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$graphics.Clear([System.Drawing.Color]::FromArgb(5,10,19))
$ring = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(168,210,255)),12
$graphics.DrawEllipse($ring,44,44,168,168)
$core = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(90,168,255))
$graphics.FillEllipse($core,99,99,58,58)
$dot = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(220,251,255))
$graphics.FillEllipse($dot,117,20,22,22)
$pngPath = Join-Path $outputFolder 'icon.png'
$bitmap.Save($pngPath,[System.Drawing.Imaging.ImageFormat]::Png)
$png = [System.IO.File]::ReadAllBytes($pngPath)
$stream = [System.IO.File]::Create((Join-Path $outputFolder 'icon.ico'))
$writer = New-Object System.IO.BinaryWriter $stream
$writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]1)
$writer.Write([byte]0); $writer.Write([byte]0); $writer.Write([byte]0); $writer.Write([byte]0)
$writer.Write([uint16]1); $writer.Write([uint16]32); $writer.Write([uint32]$png.Length); $writer.Write([uint32]22)
$writer.Write($png)
$writer.Dispose(); $graphics.Dispose(); $bitmap.Dispose(); $ring.Dispose(); $core.Dispose(); $dot.Dispose()
