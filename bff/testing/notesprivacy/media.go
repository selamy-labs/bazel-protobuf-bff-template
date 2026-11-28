package notesprivacy

import (
	"fmt"
	"image"
	"image/color"
	"image/color/palette"
	"image/draw"
	"image/gif"
	"image/png"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// BrightLumaThreshold matches grayscale brightness >= 160 used across demo evidence checks.
const BrightLumaThreshold = 160

// MediaReport summarizes animated GIF output and BT.601 frame bright-pixel ratio.
type MediaReport struct {
	GIFPath          string  `json:"gifPath"`
	FrameCount       int     `json:"frameCount"`
	TotalPixels      int64   `json:"totalPixels"`
	BrightPixels     int64   `json:"brightPixels"`
	BrightRatio      float64 `json:"brightRatio"`
	BrightRatioFixed string  `json:"brightRatioFixed"`
}

// RenderEvidenceGIF computes Bright Ratio across PNG frames in framesDir and encodes gifPath.
func RenderEvidenceGIF(framesDir string, gifPath string, delayCS int) (MediaReport, error) {
	if delayCS <= 0 {
		delayCS = 8
	}
	framePaths, listErr := listPNGFrames(framesDir)
	if listErr != nil {
		return MediaReport{}, listErr
	}
	if len(framePaths) == 0 {
		return MediaReport{}, fmt.Errorf("notesprivacy media: no png frames in %q", framesDir)
	}
	framePaths = sampleFrames(framePaths, 45)

	anim := &gif.GIF{}
	var totalPixels int64
	var brightPixels int64
	for _, framePath := range framePaths {
		img, decErr := decodePNGFile(framePath)
		if decErr != nil {
			return MediaReport{}, decErr
		}
		frameBright, frameTotal := countBrightPixels(img)
		brightPixels += frameBright
		totalPixels += frameTotal

		bounds := img.Bounds()
		pal := image.NewPaletted(image.Rect(0, 0, bounds.Dx(), bounds.Dy()), palette.Plan9)
		draw.Draw(pal, pal.Bounds(), img, bounds.Min, draw.Src)
		anim.Image = append(anim.Image, pal)
		anim.Delay = append(anim.Delay, delayCS)
	}

	if writeErr := writeGIFFile(gifPath, anim); writeErr != nil {
		return MediaReport{}, writeErr
	}
	ratio := 0.0
	if totalPixels > 0 {
		ratio = float64(brightPixels) / float64(totalPixels)
	}
	return MediaReport{
		GIFPath:          gifPath,
		FrameCount:       len(framePaths),
		TotalPixels:      totalPixels,
		BrightPixels:     brightPixels,
		BrightRatio:      ratio,
		BrightRatioFixed: fmt.Sprintf("%.4f", ratio),
	}, nil
}

func sampleFrames(paths []string, target int) []string {
	if target <= 1 || len(paths) <= target {
		return paths
	}
	out := make([]string, target)
	last := len(paths) - 1
	for i := 0; i < target; i++ {
		idx := (i * last) / (target - 1)
		out[i] = paths[idx]
	}
	return out
}

func listPNGFrames(framesDir string) ([]string, error) {
	entries, err := os.ReadDir(framesDir)
	if err != nil {
		return nil, fmt.Errorf("notesprivacy media read dir %q: %w", framesDir, err)
	}
	var names []string
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".png") {
			continue
		}
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	paths := make([]string, 0, len(names))
	for _, name := range names {
		paths = append(paths, filepath.Join(framesDir, name))
	}
	return paths, nil
}

func decodePNGFile(path string) (img image.Image, err error) {
	file, openErr := os.Open(path)
	if openErr != nil {
		return nil, fmt.Errorf("notesprivacy media open frame %q: %w", path, openErr)
	}
	defer func() {
		if closeErr := file.Close(); closeErr != nil && err == nil {
			err = closeErr
		}
	}()
	decoded, decErr := png.Decode(file)
	if decErr != nil {
		return nil, fmt.Errorf("notesprivacy media decode png %q: %w", path, decErr)
	}
	return decoded, nil
}

func writeGIFFile(path string, anim *gif.GIF) (err error) {
	if mkErr := os.MkdirAll(filepath.Dir(path), 0o755); mkErr != nil {
		return fmt.Errorf("notesprivacy media mkdir %q: %w", filepath.Dir(path), mkErr)
	}
	file, createErr := os.Create(path)
	if createErr != nil {
		return fmt.Errorf("notesprivacy media create gif %q: %w", path, createErr)
	}
	defer func() {
		if closeErr := file.Close(); closeErr != nil && err == nil {
			err = closeErr
		}
	}()
	if encErr := gif.EncodeAll(file, anim); encErr != nil {
		return fmt.Errorf("notesprivacy media encode gif %q: %w", path, encErr)
	}
	return nil
}

func countBrightPixels(img image.Image) (bright int64, total int64) {
	bounds := img.Bounds()
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			total++
			nrgba, ok := color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA)
			if !ok {
				continue
			}
			lumaScaled := 299*int(nrgba.R) + 587*int(nrgba.G) + 114*int(nrgba.B)
			if lumaScaled >= BrightLumaThreshold*1000 {
				bright++
			}
		}
	}
	return bright, total
}
