import http.client
import io
import os
import sys
from urllib.parse import urlsplit

import pyarrow.parquet as pq

from fixtures import ROWS, SELECTED, reference


class Remote(io.RawIOBase):
    def __init__(self):
        self.conn = http.client.HTTPConnection(urlsplit(os.environ["SEEKDIFF_URL"]).netloc,
                                               timeout=10)
        self.conn.request("HEAD", "/data.parquet")
        response = self.conn.getresponse()
        response.read()
        if response.status != 200:
            raise IOError(response.status)
        self.size = int(response.getheader("Content-Length"))
        self.pos = 0

    def readable(self):
        return True

    def seekable(self):
        return True

    def seek(self, offset, whence=0):
        position = (0, self.pos, self.size)[whence] + offset
        if position < 0:
            raise ValueError("negative position")
        self.pos = position
        return position

    def tell(self):
        return self.pos

    def read(self, n=-1):
        end = self.size if n < 0 else min(self.size, self.pos + n)
        if end <= self.pos:
            return b""
        self.conn.request("GET", "/data.parquet",
                          headers={"Range": f"bytes={self.pos}-{end - 1}"})
        response = self.conn.getresponse()
        data = response.read()
        if response.status != 206 or len(data) != end - self.pos:
            raise IOError("unexpected range response")
        self.pos = end
        return data

    def close(self):
        self.conn.close()
        super().close()


if __name__ == "__main__":
    size, setting = sys.argv[1:]
    with Remote() as source:
        reader = pq.ParquetFile(source, pre_buffer={"on": True, "off": False}[setting])
        actual = reader.read(columns=SELECTED, use_threads=False)
    if not actual.equals(reference(ROWS[size]).select(SELECTED)):
        raise ValueError("projected values differ from reference")
