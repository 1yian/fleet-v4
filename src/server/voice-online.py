import array
import json
import sys

import sherpa_onnx

recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
    tokens='tokens.txt', encoder='encoder.int8.onnx', decoder='decoder.int8.onnx',
    joiner='joiner.int8.onnx', num_threads=4, sample_rate=16000, feature_dim=80,
    enable_endpoint_detection=False, decoding_method='modified_beam_search',
)
stream = recognizer.create_stream()


def emit(kind, **fields):
    print(json.dumps(dict(kind=kind, **fields)), flush=True)


def decode():
    while recognizer.is_ready(stream):
        recognizer.decode_stream(stream)
    return recognizer.get_result(stream).strip()


emit('ready')
previous = ''
while data := sys.stdin.buffer.read(3200):
    samples = array.array('h', data)
    stream.accept_waveform(16000, [sample / 32768 for sample in samples])
    text = decode()
    if text != previous:
        emit('partial', text=text)
        previous = text

stream.accept_waveform(16000, [0.0] * 8000)
stream.input_finished()
emit('final', text=decode())
