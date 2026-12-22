"""Builds the wall and ceiling model the app downloads: weights/*.bin and public/models/*.onnx.

Source: tue-mps/ade20k_panoptic_eomt_large_640 (EoMT-L, MIT), 1.27 GB in 32-bit floats.
The result is about 345 MB: weights in 8 bits, and only the wall and ceiling probabilities as output.

    pip install torch transformers onnx onnxscript
    python scripts/build-model.py

It prints the size and SHA-256 of every part. After a change, commit the weights first, then put
that commit and the new values in public/segment-worker.js.
"""
import hashlib
import pathlib
import tempfile

import numpy as np
import onnx
import torch
from onnx import helper, numpy_helper
from onnx.external_data_helper import set_external_data
from transformers import EomtForUniversalSegmentation

SOURCE = "tue-mps/ade20k_panoptic_eomt_large_640"
REVISION = "4d0ace83675d88497d6c4a10e17a0f46047685a5"
WALL, CEILING = 0, 5  # ADE20K class indices
PARTS = 4  # GitHub refuses files over 100 MB
ROOT = pathlib.Path(__file__).resolve().parent.parent
WEIGHTS = ROOT / "weights"
GRAPH = ROOT / "public/models/eomt-large-640.onnx"


class Upsample(torch.nn.Module):
    """A 2x2 transposed convolution with stride 2, written as a matrix product."""

    def __init__(self, conv):
        super().__init__()
        assert conv.kernel_size == conv.stride == (2, 2) and conv.groups == 1
        self.channels = conv.out_channels
        self.weight = torch.nn.Parameter(conv.weight.detach().flatten(1).clone())
        self.bias = torch.nn.Parameter(conv.bias.detach().view(1, -1, 1, 1).clone())

    def forward(self, x):
        _, c, h, w = x.shape
        x = x.flatten(2).transpose(1, 2) @ self.weight
        x = x.view(h, w, self.channels, 4).permute(2, 0, 1, 3).reshape(self.channels * h, w, 2, 2)
        return x.transpose(1, 2).reshape(1, self.channels, 2 * h, 2 * w) + self.bias


class Surfaces(torch.nn.Module):
    """EoMT's forward pass, written with operations that are fast on WebGPU, plus the last step:
    the per-query classes and masks combined into probability maps of walls and ceiling."""

    def __init__(self, model):
        super().__init__()
        self.model = model
        for block in model.upscale_block.block:
            block.conv1 = Upsample(block.conv1)

    def masks(self, tokens):
        model, queries = self.model, self.model.config.num_queries
        patches = tokens[:, queries + model.embeddings.num_prefix_tokens:].transpose(1, 2)
        features = model.upscale_block(patches.reshape(1, -1, *model.grid_size))
        masks = model.mask_head(tokens[:, :queries]) @ features.flatten(2)
        return masks.view(1, queries, *features.shape[2:])

    def forward(self, pixel_values):
        model, config = self.model, self.model.config
        x = model.embeddings(pixel_values)
        first = config.num_hidden_layers - config.num_blocks
        for i, layer in enumerate(model.layers):
            mask = None
            if i == first:
                x = torch.cat((model.query.weight[None], x), dim=1)
            if i >= first:
                # Each query only looks at the patches its own mask covers so far.
                masks = torch.nn.functional.interpolate(
                    self.masks(model.layernorm(x)), size=model.grid_size, mode="bilinear").flatten(2)
                n, q = x.shape[1], config.num_queries
                hidden = (masks <= 0).float() * -1e9
                mask = torch.cat((torch.zeros(1, q, n - hidden.shape[2]), hidden), dim=2)
                mask = torch.cat((mask, torch.zeros(1, n - q, n)), dim=1)[:, None]
            x = layer(x, mask)
        x = model.layernorm(x)
        classes = model.class_predictor(x[:, :config.num_queries]).softmax(-1)[..., :-1]
        masks = self.masks(x).sigmoid()
        weights = torch.cat((classes[..., WALL:WALL + 1], classes[..., CEILING:CEILING + 1],
                             classes.sum(-1, keepdim=True)), dim=2)
        maps = weights.transpose(1, 2) @ masks.flatten(2)
        return (maps[:, :2] / maps[:, 2:].clamp(min=1e-6)).view(1, 2, *masks.shape[2:])


def export(path):
    model = EomtForUniversalSegmentation.from_pretrained(SOURCE, revision=REVISION, dtype=torch.float32).eval()
    torch.onnx.export(
        Surfaces(model).eval(), (torch.randn(1, 3, 640, 640),), str(path),
        input_names=["pixel_values"], output_names=["surfaces"], opset_version=20, dynamo=True, external_data=True,
    )
    return onnx.load(path)


def quantize(model):
    """Stores the weights of all matrix products in 8 bits, with one scale per output column.

    They are widened again on the GPU right before use. ONNX Runtime also has an operator that
    computes with 8-bit weights directly (MatMulNBits), but on WebGPU it is four times slower.
    """
    graph = model.graph
    tensors = {t.name: t for t in graph.initializer}
    nodes = []
    for node in graph.node:
        if node.op_type == "MatMul" and node.input[1] in tensors:
            tensor = tensors.pop(node.input[1])
            weights = numpy_helper.to_array(tensor)
            scale = np.maximum(np.abs(weights).max(axis=0) / 127, 1e-12).astype(np.float32)
            graph.initializer.remove(tensor)
            graph.initializer.extend([
                numpy_helper.from_array(np.round(weights / scale).astype(np.int8), tensor.name + "_int8"),
                numpy_helper.from_array(scale, tensor.name + "_scale"),
            ])
            nodes.append(helper.make_node(
                "DequantizeLinear", [tensor.name + "_int8", tensor.name + "_scale"], [tensor.name],
                name=tensor.name + "_widen", axis=1))
        nodes.append(node)
    del graph.node[:]
    graph.node.extend(nodes)
    # What is left in floating point is stored in half precision and widened when the model loads.
    casts = []
    for tensor in list(model.graph.initializer):
        if tensor.data_type != onnx.TensorProto.FLOAT or np.prod(tensor.dims) < 25_000 or not tensor.raw_data:
            continue
        half = numpy_helper.from_array(numpy_helper.to_array(tensor).astype(np.float16), tensor.name + "_half")
        casts.append(helper.make_node("Cast", [half.name], [tensor.name], name=half.name + "_cast", to=1))
        model.graph.initializer.remove(tensor)
        model.graph.initializer.append(half)
    for i, node in enumerate(casts):
        model.graph.node.insert(i, node)
    return model


def save(model):
    large = [t for t in model.graph.initializer if np.prod(t.dims) > 1024]
    data = {t.name: numpy_helper.to_array(t).tobytes() for t in large}
    limit = sum(map(len, data.values())) / PARTS + 1_500_000
    parts = [bytearray()]
    for tensor in large:
        raw = data[tensor.name]
        if len(parts[-1]) + len(raw) > limit and len(parts) < PARTS:
            parts.append(bytearray())
        part = parts[-1]
        part.extend(b"\0" * (-len(part) % 4096))
        tensor.raw_data = b"\0"  # set_external_data insists on it
        set_external_data(tensor, f"{len(parts)}.bin", len(part), len(raw))
        for field in ("raw_data", "float_data", "int32_data", "int64_data"):
            tensor.ClearField(field)
        part.extend(raw)
    del model.metadata_props[:], model.graph.metadata_props[:], model.graph.value_info[:]
    for node in model.graph.node:
        del node.metadata_props[:]
        node.ClearField("doc_string")
    WEIGHTS.mkdir(exist_ok=True)
    GRAPH.parent.mkdir(exist_ok=True)
    GRAPH.write_bytes(model.SerializeToString())
    for i, part in enumerate(parts, 1):
        (WEIGHTS / f"{i}.bin").write_bytes(part)
        print(f"{i}.bin", len(part), hashlib.sha256(part).hexdigest())


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        save(quantize(export(pathlib.Path(folder) / "model.onnx")))
