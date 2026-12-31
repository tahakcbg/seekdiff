#include "server.hpp"
#include "files.hpp"
#include "output.hpp"
#include <boost/asio.hpp>
#include <boost/beast/core.hpp>
#include <chrono>
#include <cstdio>
#include <fcntl.h>
#include <iostream>
#include <memory>
#include <optional>
#include <spawn.h>
#include <sys/wait.h>
#include <system_error>

extern char **environ;

namespace sd {
namespace {
namespace net = boost::asio;
namespace beast = boost::beast;
using net::awaitable;
using net::use_awaitable;
using net::ip::tcp;
using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;

class Child {
    pid_t pid = -1;

  public:
    void start(char **argv, const std::string &url) {
        if (setenv("SEEKDIFF_URL", url.c_str(), 1))
            check(errno, "setenv");
        posix_spawnattr_t attr;
        check(posix_spawnattr_init(&attr), "spawn attributes");
        short flags = POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF;
        sigset_t defaults;
        sigemptyset(&defaults);
        sigaddset(&defaults, SIGPIPE);
        int err = posix_spawnattr_setflags(&attr, flags);
        if (!err)
            err = posix_spawnattr_setpgroup(&attr, 0);
        if (!err)
            err = posix_spawnattr_setsigdefault(&attr, &defaults);
        pid_t child = -1;
        if (!err)
            err = posix_spawnp(&child, *argv, nullptr, &attr, argv, environ);
        posix_spawnattr_destroy(&attr);
        check(err, *argv);
        pid = child;
    }
    void send(int sig) const {
        if (pid > 0)
            kill(-pid, sig);
    }
    std::optional<int> reap(bool cancelled) {
        if (pid < 0)
            return {};
        int status;
        pid_t r;
        do {
            r = waitpid(pid, &status, WNOHANG);
        } while (r < 0 && errno == EINTR);
        if (r < 0)
            check(errno, "waitpid");
        if (!r)
            return {};
        if (cancelled)
            send(SIGKILL);
        pid = -1;
        return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    }
    ~Child() {
        if (pid > 0) {
            send(SIGKILL);
            while (waitpid(pid, nullptr, 0) < 0 && errno == EINTR) {
            }
        }
    }
};

struct Reply {
    File file;
    Range range;
    Selection selection{400};
    std::string path, method;
    bool close = false;
};
Reply prepare(Root &root, const Request &r) {
    Reply p;
    p.path = canonical(r.target());
    p.method = r.method() == http::verb::get    ? "GET"
               : r.method() == http::verb::head ? "HEAD"
                                                : "OTHER";
    using F = http::field;
    if ((r.version() == 11 && (r.count(F::host) != 1 || r[F::host].empty())) || r.chunked() ||
        (r.count(F::content_length) && r[F::content_length] != "0") || r.count(F::expect)) {
        p.close = true;
        if (r.count(F::expect))
            p.selection.status = 417;
    } else if (p.method == "OTHER")
        p.selection.status = 405;
    else if (!p.path.empty()) {
        p.file = root.open_file(p.path);
        if (p.file.fd.value < 0)
            p.selection.status = 404;
    }
    if (r.count(F::range) > 1)
        p.range = {"multiple", {200, 0, p.file.size}};
    else if (r.count(F::range))
        p.range = parse_range(r[F::range], p.file.size);
    if (p.file.fd.value >= 0)
        p.selection = select(r, p.range, p.file.tag, p.file.modified, p.file.size);
    return p;
}

http::response<http::empty_body> header(const Reply &p, const Request &r) {
    using F = http::field;
    auto [status, offset, length] = p.selection;
    http::response<http::empty_body> h{static_cast<http::status>(status), r.version()};
    h.keep_alive(r.keep_alive() && !p.close);
    h.set(F::date, http_date(std::time(nullptr)));
    if (status != 304)
        h.content_length(static_cast<uint64_t>(length));
    if (status == 405)
        h.set(F::allow, "GET, HEAD");
    if (p.file.fd.value >= 0) {
        h.set(F::accept_ranges, "bytes");
        h.set(F::etag, p.file.tag);
        h.set(F::last_modified, http_date(p.file.modified));
        if (status == 206)
            h.set(F::content_range, "bytes " + std::to_string(offset) + "-" +
                                        std::to_string(offset + length - 1) + "/" +
                                        std::to_string(p.file.size));
        if (status == 416)
            h.set(F::content_range, "bytes */" + std::to_string(p.file.size));
    }
    return h;
}

struct Client {
    beast::tcp_stream stream;
    net::steady_timer timer{stream.get_executor()};
    void close() {
        timer.cancel();
        stream.close();
    }
    bool active = false;
    explicit Client(tcp::socket socket) : stream(std::move(socket)) {}
};

struct Server {
    Pacing pacing;
    Root root;
    std::optional<Output> trace;
    net::io_context io{1};
    tcp::acceptor listener{io, {net::ip::address_v4::loopback(), 0}};
    net::signal_set signals{io, SIGINT, SIGTERM, SIGCHLD};
    net::steady_timer deadline{io};
    Child child;
    std::map<Num, Client> clients;
    Clock::time_point start = Clock::now();
    Num requests = 0;
    int result = 0, interrupted = 0;

    Server(const char *path, const char *output, Pacing config)
        : pacing(config), root(path, output) {
        if (output)
            trace.emplace(root.output_path(output));
    }
    Num now() const {
        return std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now() - start).count();
    }

    awaitable<void> session(Client &client, Num id) {
        auto &stream = client.stream;
        beast::flat_buffer buffer(32768);
        std::array<char, 65536> data;
        beast::error_code ec;
        auto token = net::redirect_error(use_awaitable, ec);
        while (listener.is_open()) {
            http::request_parser<http::empty_body> parser;
            parser.header_limit(16384);
            stream.expires_after(30s);
            co_await http::async_read_header(stream, buffer, parser, token);
            if (ec) {
                if (ec.category() == http::make_error_code(http::error::bad_method).category() &&
                    ec != http::error::end_of_stream) {
                    http::response<http::empty_body> bad{
                        ec == http::error::header_limit
                            ? http::status::request_header_fields_too_large
                            : http::status::bad_request,
                        11};
                    bad.keep_alive(false);
                    bad.content_length(0);
                    co_await http::async_write(stream, bad, token);
                }
                break;
            }
            client.active = true;
            auto begin = now(), number = ++requests;
            auto &req = parser.get();
            auto reply = prepare(root, req);
            auto res = header(reply, req);
            http::response_serializer<http::empty_body> sr{res};
            if (!stream.socket().is_open())
                ec = net::error::operation_aborted;
            if (!ec && pacing.delay_ms) {
                client.timer.expires_after(std::chrono::milliseconds(pacing.delay_ms));
                co_await client.timer.async_wait(token);
            }
            if (!ec) {
                stream.expires_after(30s);
                co_await http::async_write_header(stream, sr, token);
            }
            auto [status, offset, length] = reply.selection;
            Num written = 0;
            auto body = reply.method == "GET" ? length : 0;
            while (!ec && written < body) {
                auto chunk = std::min<Num>(body - written, data.size());
                if (!stream.socket().is_open()) {
                    ec = net::error::operation_aborted;
                    break;
                }
                if (pacing.rate_kib) {
                    auto rate = pacing.rate_kib * 1024;
                    chunk = std::min(chunk, rate);
                    auto ns = (chunk * 1000000000 + rate - 1) / rate;
                    client.timer.expires_after(std::chrono::nanoseconds(ns));
                    co_await client.timer.async_wait(token);
                    if (ec)
                        break;
                }
                auto count = static_cast<size_t>(chunk);
                auto n = read_at(reply.file.fd.value, data.data(), count, offset + written);
                if (n <= 0)
                    throw std::runtime_error("cannot read fixture: " + reply.path);
                stream.expires_after(30s);
                auto sent = co_await net::async_write(
                    stream, net::buffer(data.data(), static_cast<size_t>(n)), token);
                written += static_cast<Num>(sent);
            }
            if (trace)
                trace->write({{"request", number},
                              {"connection", id},
                              {"path", reply.path},
                              {"method", reply.method},
                              {"range", reply.range.label},
                              {"status", status},
                              {"offset", offset},
                              {"length", length},
                              {"written", written},
                              {"complete", !ec && written == body},
                              {"start_ns", begin},
                              {"end_ns", now()}});
            client.active = false;
            if (ec || !res.keep_alive())
                break;
        }
        stream.socket().shutdown(tcp::socket::shutdown_send, ec);
    }
    awaitable<void> accept() {
        Num id = 0;
        while (listener.is_open()) {
            beast::error_code ec;
            auto socket = co_await listener.async_accept(net::redirect_error(use_awaitable, ec));
            if (!listener.is_open())
                break;
            if (ec == net::error::connection_aborted)
                continue;
            if (ec)
                throw boost::system::system_error(ec);
            if (clients.size() >= 128)
                continue;
            socket.set_option(tcp::no_delay(true), ec);
            if (ec)
                continue;
            auto &client = clients.try_emplace(++id, std::move(socket)).first->second;
            net::co_spawn(io, session(client, id), [this, id](std::exception_ptr err) {
                clients.erase(id);
                if (!listener.is_open() && clients.empty())
                    deadline.cancel();
                if (err)
                    std::rethrow_exception(err);
            });
        }
    }
    void stop() {
        listener.close();
        deadline.cancel();
        signals.cancel();
        for (auto &[id, client] : clients) {
            if (trace || !client.active)
                client.close();
        }
        if (!trace && !clients.empty()) {
            deadline.expires_after(2s);
            deadline.async_wait([this](beast::error_code ec) {
                if (!ec)
                    for (auto &[id, client] : clients)
                        client.close();
            });
        }
    }
    void watch() {
        signals.async_wait([this](beast::error_code ec, int sig) {
            if (ec)
                return;
            if (sig != SIGCHLD) {
                if (!trace) {
                    stop();
                    return;
                }
                child.send(interrupted ? SIGKILL : sig);
                interrupted = sig;
                deadline.expires_after(2s);
                deadline.async_wait([this](beast::error_code e) {
                    if (!e)
                        child.send(SIGKILL);
                });
            }
            if (auto status = child.reap(interrupted != 0)) {
                result = interrupted ? 128 + interrupted : *status;
                stop();
            } else
                watch();
        });
    }
};
}

int run(const char *path, const char *output, char **command, Pacing pacing) {
    signal(SIGPIPE, SIG_IGN);
    Server server(path, output, pacing);
    auto url = "http://127.0.0.1:" + std::to_string(server.listener.local_endpoint().port());
    server.watch();
    if (output) {
        if (pacing.enabled())
            server.trace->write({{"seekdiff", 1},
                                 {"policy", "paced-single-range-v1"},
                                 {"delay_ms", pacing.delay_ms},
                                 {"rate_kib", pacing.rate_kib}});
        else
            server.trace->write({{"seekdiff", 1}, {"policy", "single-range-v1"}});
        if (fcntl(server.listener.native_handle(), F_SETFD, FD_CLOEXEC) < 0)
            check(errno, "listener");
        server.child.start(command, url);
    } else
        std::cout << url << std::endl;
    net::co_spawn(server.io, server.accept(), [](std::exception_ptr e) {
        if (e)
            std::rethrow_exception(e);
    });
    server.io.run();
    if (output) {
        auto elapsed = server.now();
        server.signals.remove(SIGCHLD);
        server.io.restart();
        server.signals.async_wait([](beast::error_code ec, int sig) {
            if (!ec && sig != SIGCHLD)
                throw std::runtime_error("interrupted while fingerprinting");
        });
        auto files = server.root.fingerprints([&] { server.io.poll(); });
        server.trace->write({{"end", true},
                             {"requests", server.requests},
                             {"elapsed_ns", elapsed},
                             {"exit", server.result},
                             {"files", std::move(files)}});
        server.trace->publish();
        std::cerr << "seekdiff: " << server.requests << " requests, exit " << server.result << ", "
                  << output << "\n";
    }
    return server.result;
}
}
